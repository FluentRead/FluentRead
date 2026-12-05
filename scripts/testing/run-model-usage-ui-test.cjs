'use strict';

// Production-only focused regression. The temporary Edge profile is launched with
// the shared macOS focus-safe helper; no user browser or network provider is used.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const execFileAsync = promisify(execFile);

function argument(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const extensionDir = path.resolve(argument('extension-dir', '.output/chrome-mv3'));
const playwrightRoot = path.resolve(argument('playwright-root', ''));
const focusHelper = path.resolve(argument('focus-safe-helper', ''));
const artifactsDir = path.resolve(argument('artifacts-dir', '/private/tmp/fluentread-model-usage-ui'));
const browserPath = argument('browser-path', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
const timeout = Number(argument('timeout', '30000'));
const dashboardSelector = '#settings-model-usage';

assert.equal(process.platform, 'darwin', '本专项仅使用 macOS 隔离 Edge 防抢焦点流程');
assert.ok(fs.existsSync(focusHelper), `防抢焦点 helper 不存在：${focusHelper}`);
assert.ok(fs.existsSync(path.join(extensionDir, 'manifest.json')), `扩展产物不存在：${extensionDir}`);
assert.ok(!extensionDir.endsWith('-dev'), '本专项必须使用 production 扩展产物');
const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
assert.ok(!manifest.name.includes('DEV'), '不接受开发扩展作为 production 验证');
const optionsPath = manifest.options_page || manifest.options_ui?.page;
assert.ok(optionsPath, '清单必须声明 options 页面');
const {chromium} = require(path.join(playwrightRoot, 'playwright'));
const {launchFocusSafePersistentContext, newPageWithoutForeground} = require(focusHelper);

async function assertBackground(context, label) {
  const session = await context.browser().newBrowserCDPSession();
  try {
    const {processInfo} = await session.send('SystemInfo.getProcessInfo');
    const browserPid = processInfo.find(process => process.type === 'browser')?.id;
    assert.ok(Number.isInteger(browserPid), '无法读取测试浏览器精确 PID');
    const {stdout} = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', [
      "ObjC.import('AppKit');",
      'const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;',
      'JSON.stringify({pid: Number(app.processIdentifier), name: ObjC.unwrap(app.localizedName)});',
    ].join('\n')], {timeout: 5000});
    const frontmost = JSON.parse(stdout.trim());
    assert.ok(Number.isInteger(frontmost.pid), '无法读取 macOS 前台应用');
    assert.notEqual(frontmost.pid, browserPid, `测试 Edge 成为了前台应用：${label}`);
    return {label, browserPid, frontmost, browserFrontmost: false};
  } finally {
    await session.detach().catch(() => {});
  }
}

function fixtures() {
  const now = Date.now();
  const localDay = daysAgo => {
    const date = new Date(now);
    date.setDate(date.getDate() - daysAgo);
    date.setHours(12, 0, 0, 0);
    return date.getTime();
  };
  const base = {schemaVersion: 1, durationMs: 420, purpose: 'translation', outcome: 'success', usageAvailability: 'reported', statusCode: 200};
  const event = (id, daysAgo, serviceId, model, extra = {}) => ({
    ...base, id, startedAt: daysAgo ? localDay(daysAgo) : now - 1000,
    serviceId, configuredModel: model, actualModel: model, model, ...extra,
  });
  const events = [
    event('usage-ui-kimi-today', 0, 'moonshot', 'kimi-k2.6', {inputTokens: 120, outputTokens: 80, totalTokens: 200, cachedInputTokens: 20, cacheWriteTokens: 10, reasoningTokens: 30}),
    event('usage-ui-kimi-yesterday', 1, 'moonshot', 'kimi-k2.6', {inputTokens: 180, outputTokens: 120, totalTokens: 300}),
    event('usage-ui-openai-five-days', 5, 'openai', 'gpt-5.6-luna', {inputTokens: 100, outputTokens: 50, totalTokens: 150}),
    event('usage-ui-kimi-ten-days', 10, 'moonshot', 'kimi-k3', {inputTokens: 420, outputTokens: 180, totalTokens: 600}),
    event('usage-ui-kimi-unreported', 0, 'moonshot', 'kimi-k2.6', {startedAt: now - 500, usageAvailability: 'unreported'}),
    event('usage-ui-deepseek-error', 0, 'deepseek', 'deepseek-chat', {startedAt: now - 250, outcome: 'error', usageAvailability: 'unreported', statusCode: 429}),
  ];
  return {events, event};
}

async function seed(page, events) {
  await page.evaluate(async items => {
    const resetResponse = await chrome.runtime.sendMessage({type: 'modelUsage', action: 'reset'});
    if (resetResponse?.success !== true) throw new Error(`重置模型用量失败：${JSON.stringify(resetResponse)}`);
    if (!items.length) return;
    const transferEvents = items.map(({model: _ignored, ...rest}) => ({...rest, schemaVersion: 1}));
    const importResponse = await chrome.runtime.sendMessage({
      type: 'modelUsage',
      action: 'import',
      document: {
        format: 'fluentread-model-usage',
        version: 1,
        exportedAt: Date.now(),
        events: transferEvents,
      },
    });
    if (importResponse?.success !== true) throw new Error(`导入模型用量失败：${JSON.stringify(importResponse)}`);
  }, events);
  await page.locator(`${dashboardSelector} .fr-stats-actions .fr-stats-btn`).nth(1).click();
}

async function waitTotals(page, tokens, requests) {
  await page.waitForFunction(({tokens, requests}) => {
    const values = [...document.querySelectorAll('#settings-model-usage .fr-stats-kpi-value')];
    const total = values[0];
    const req = values[1];
    const parseDigits = el => Number((el?.getAttribute('aria-label') || el?.textContent || '').replace(/[^0-9]/g, ''));
    return parseDigits(total) === tokens
      && parseDigits(req) === requests
      && document.querySelector('#settings-model-usage .fr-stats-kpi-grid')?.getAttribute('aria-busy') === 'false';
  }, {tokens, requests}, {timeout});
}

async function selectFilter(page, label, optionText) {
  const input = page.locator(`input[aria-label="${label}"]`);
  await input.locator('xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " el-select__wrapper ")][1]').click();
  const dropdown = page.locator('.el-select-dropdown:visible').first();
  await dropdown.waitFor({state: 'visible', timeout});
  await dropdown.getByRole('option', {name: optionText, exact: true}).click();
  await dropdown.waitFor({state: 'hidden', timeout});
}

async function capture(page, report, name) {
  const file = path.join(artifactsDir, `${name}.png`);
  await page.screenshot({path: file, fullPage: false});
  report.screenshots.push(file);
}

async function readHintTooltip(page, trigger) {
  await trigger.waitFor({state: 'visible', timeout});
  await trigger.focus();
  const popper = page.locator('.fr-stats-tooltip-popper:visible').last();
  await popper.waitFor({state: 'visible', timeout});
  const text = (await popper.textContent())?.replace(/\s+/gu, ' ').trim() || '';
  await trigger.press('Escape');
  await popper.waitFor({state: 'hidden', timeout}).catch(() => {});
  return text;
}

async function layout(page) {
  return page.evaluate(() => {
    const dashboard = document.querySelector('#settings-model-usage');
    const root = document.documentElement;
    const rect = dashboard.getBoundingClientRect();
    const selectors = ['.fr-stats-toolbar', '.fr-stats-chart-plot', '.fr-stats-chart-readout', '.usage-composition-card'];
    const children = selectors.map(selector => {
      const element = dashboard.querySelector(selector);
      const bounds = element?.getBoundingClientRect();
      return {selector, visible: Boolean(bounds?.width && bounds?.height), left: bounds?.left, right: bounds?.right,
        overflow: Boolean(element && element.scrollWidth > element.clientWidth + 1)};
    });
    const axisLabels = [...dashboard.querySelectorAll('.fr-stats-chart-label:not(.muted)')].map(element => ({
      text: element.textContent, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth,
      textOverflow: getComputedStyle(element).textOverflow,
    }));
    const coverageHint = dashboard.querySelector('[data-testid="usage-coverage-hint"]');
    return {width: innerWidth, height: innerHeight, documentOverflow: root.scrollWidth > root.clientWidth + 1,
      dashboardLeft: rect.left, dashboardRight: rect.right, children, axisLabels,
      coverageBackground: coverageHint ? getComputedStyle(coverageHint).backgroundColor : ''};
  });
}

function assertLayout(metrics) {
  assert.equal(metrics.documentOverflow, false, `${metrics.width}px 页面横向溢出`);
  assert.ok(metrics.dashboardLeft >= -1 && metrics.dashboardRight <= metrics.width + 1, '用量页超出视口');
  for (const child of metrics.children) {
    assert.ok(child.visible, `${child.selector} 缺失`);
    assert.ok(child.left >= metrics.dashboardLeft - 1 && child.right <= metrics.dashboardRight + 1, `${child.selector} 超出用量页`);
    assert.equal(child.overflow, false, `${metrics.width}px ${child.selector} 内部横向溢出`);
  }
  assert.ok(metrics.axisLabels.length >= 2, '趋势图至少显示首尾日期');
  for (const label of metrics.axisLabels) {
    assert.notEqual(label.textOverflow, 'ellipsis', `趋势日期不应省略：${label.text}`);
    assert.ok(label.scrollWidth <= label.clientWidth + 1, `趋势日期裁切：${JSON.stringify(label)}`);
  }
}

async function main() {
  fs.mkdirSync(artifactsDir, {recursive: true});
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluentread-model-usage-profile-'));
  const profileIdentity = fs.lstatSync(profileDir);
  const ownerFile = path.join(profileDir, '.fluentread-ui-test-owner');
  const owner = `${process.pid}-${Date.now()}`;
  fs.writeFileSync(ownerFile, owner, {flag: 'wx'});
  const report = {ok: false, suite: 'model-usage', artifactType: 'production', extensionDir, artifactsDir,
    browser: 'isolated Microsoft Edge', manifest: {version: manifest.version, optionsPath},
    launchMode: null, focusPolicy: null, windowPlacement: null, assertions: {}, caseCoverage: [],
    responsive: [], focusChecks: [], consoleErrors: [], contextConsoleErrors: [], screenshots: []};
  let launched;
  let page;
  try {
    launched = await launchFocusSafePersistentContext({chromium, profileDir, browserPath, headless: false, background: true,
      browserArgs: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`, '--no-first-run', '--no-default-browser-check'],
      viewport: {width: 1440, height: 1000}, timeout});
    Object.assign(report, {launchMode: launched.launchMode, focusPolicy: launched.focusPolicy, windowPlacement: launched.windowPlacement});
    assert.equal(report.launchMode, 'macos-background-cdp');
    assert.equal(report.focusPolicy, 'launchservices-no-foreground');
    assert.equal(report.windowPlacement.mode, 'background-visible-no-focus');
    assert.equal(report.windowPlacement.browserFrontmost, false);
    const {context} = launched;
    const expectedOrigin = manifest.key
      ? `chrome-extension://${[...crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)].map(char => String.fromCharCode(97 + parseInt(char, 16))).join('')}`
      : null;
    const isTargetWorker = item => expectedOrigin
      ? item.url().startsWith(`${expectedOrigin}/`)
      : item.url().startsWith('chrome-extension://');
    const worker = context.serviceWorkers().find(isTargetWorker)
      || await context.waitForEvent('serviceworker', {predicate: isTargetWorker, timeout});
    const extensionOrigin = `chrome-extension://${new URL(worker.url()).host}`;
    context.on('console', message => {
      if (message.type() === 'error') report.contextConsoleErrors.push(message.text());
    });
    page = await newPageWithoutForeground(context, timeout);
    page.on('pageerror', error => report.consoleErrors.push(`pageerror: ${error.message}`));
    page.on('console', message => {if (message.type() === 'error') report.consoleErrors.push(message.text());});
    await page.goto(`${extensionOrigin}/${optionsPath}#settings-model-usage`, {waitUntil: 'domcontentloaded', timeout});
    await page.setViewportSize({width: 1440, height: 1000});
    await page.locator(dashboardSelector).waitFor({state: 'visible', timeout});
    await page.waitForFunction(() => document.querySelector('#settings-model-usage .fr-stats-kpi-grid'), undefined, {timeout});
    report.focusChecks.push(await assertBackground(context, 'initial options'));

    const {events, event} = fixtures();
    await seed(page, events);
    const dashboard = page.locator(dashboardSelector);
    const rangeGroup = dashboard.getByRole('radiogroup', {name: '时间范围'});
    await rangeGroup.getByRole('radio', {name: '30 天', exact: true}).click();
    await waitTotals(page, 1250, 6);
    const kpiCards = await dashboard.locator('.fr-stats-kpi').allTextContents();
    assert.equal(kpiCards.length, 4, '首屏必须有四张等权统计摘要卡');
    assert.match(kpiCards[2], /16\.7%/, '缓存命中率分母必须是已报告缓存的输入 Token');
    assert.match(kpiCards[3], /255\.95/, '输出速度使用四次可计算成功请求的总输出除以总耗时');
    assert.match(kpiCards[3], /token\/s/);
    assert.match(kpiCards[3], /420\s*ms/, '平均耗时必须按全部请求计算');
    const composition = await dashboard.locator('.usage-composition-row').evaluateAll(rows => Object.fromEntries(rows.map(row => [
      row.getAttribute('data-segment'), Number(row.querySelector('dd strong')?.textContent?.replace(/[^0-9]/g, '') || 0),
    ])));
    assert.deepEqual(composition, {'regular-input': 100, 'cached-input': 20, output: 430, 'unknown-cache-input': 700});
    assert.equal(Object.values(composition).reduce((sum, value) => sum + value, 0), 1250, '缓存创建与推理不得重复加到总量');
    assert.equal(await dashboard.locator('.fr-stats-banner--warning').count(), 0, '上报率提示应收纳为图标浮层而非占行横幅');
    assert.match(await readHintTooltip(page, dashboard.locator('[data-testid="usage-coverage-hint"]')), /66\.7%/, '覆盖率必须包含失败的调用');
    const requests = dashboard.locator('section.fr-stats-disclosure');
    assert.equal(await requests.locator('.fr-stats-disclosure-trigger').getAttribute('aria-expanded'), 'false', '调用记录默认折叠以降低主视口噪音');
    await requests.locator('.fr-stats-disclosure-trigger').click();
    await requests.locator('#usage-request-log-panel tbody tr').first().waitFor({state: 'visible', timeout});
    assert.equal(await requests.locator('#usage-request-log-panel tbody tr').count(), 6);
    await selectFilter(page, '状态', '错误');
    await page.waitForFunction(() => document.querySelectorAll('#usage-request-log-panel tbody tr').length === 1, undefined, {timeout});
    assert.match(await requests.locator('#usage-request-log-panel tbody').textContent(), /DeepSeek/);
    await selectFilter(page, '状态', '全部状态');
    await selectFilter(page, '缓存', '已命中');
    await page.waitForFunction(() => document.querySelectorAll('#usage-request-log-panel tbody tr').length === 1, undefined, {timeout});
    assert.match(await requests.locator('#usage-request-log-panel tbody').textContent(), /缓存写入 10/);
    assert.match(await requests.locator('#usage-request-log-panel tbody').textContent(), /推理 30/);
    await requests.locator('#usage-request-log-panel tbody tr').first().scrollIntoViewIfNeeded();
    await capture(page, report, 'usage-request-cache-details');
    await selectFilter(page, '缓存', '全部缓存');
    const helpBtn = dashboard.locator('.fr-stats-btn--icon');
    await helpBtn.scrollIntoViewIfNeeded();
    const beforeHelp = await dashboard.locator('.fr-stats-kpi-grid').boundingBox();
    await helpBtn.click();
    await page.locator('.fr-stats-popover:visible').waitFor({state: 'visible', timeout});
    const afterHelp = await dashboard.locator('.fr-stats-kpi-grid').boundingBox();
    assert.equal(afterHelp.y, beforeHelp.y, '统计说明开关不得移动概览');
    assert.equal(afterHelp.height, beforeHelp.height);
    await capture(page, report, 'usage-statistics-help');
    await helpBtn.click();
    report.assertions.helpOverlayKeepsLayoutAndLocalTooltip = true;
    const modelRow = dashboard.locator('.fr-stats-table--clickable tbody tr').filter({hasText: 'kimi-k3'});
    await modelRow.click();
    await waitTotals(page, 600, 1);
    await modelRow.click();
    await waitTotals(page, 1250, 6);
    report.assertions.repeatModelClickClearsFilter = true;
    report.assertions.overview = {tokens: 1250, requests: 6, averageDurationMs: 420, cacheInputRate: '16.7%', composition};
    report.assertions.cacheAndReasoningNotDoubleCounted = true;
    report.assertions.lazyDisclosureAndRequestFilters = true;

    await dashboard.locator('.fr-stats-actions .fr-stats-btn').nth(1).click();
    await waitTotals(page, 1250, 6);
    await page.evaluate(() => {
      const original = chrome.runtime.sendMessage;
      const gate = {held: false, released: false, restore: () => {chrome.runtime.sendMessage = original;}};
      const delay = new Promise(resolve => {gate.release = resolve;});
      chrome.runtime.sendMessage = function(message, ...args) {
        const response = original.call(chrome.runtime, message, ...args);
        if (message?.type !== 'modelUsage' || message.action !== 'list' || gate.held) return response;
        gate.held = true;
        return Promise.resolve(response).then(async result => {
          await delay;
          gate.released = true;
          return result;
        });
      };
      window.__modelUsageResponseGate = gate;
    });
    try {
      await dashboard.locator('.fr-stats-actions .fr-stats-btn').nth(1).click();
      await page.waitForFunction(() => window.__modelUsageResponseGate.held, undefined, {timeout});
      await selectFilter(page, '服务', 'DeepSeek');
      await waitTotals(page, 0, 1);
      await page.waitForFunction(() => document.querySelectorAll('#usage-request-log-panel tbody tr').length === 1, undefined, {timeout});
      assert.match(await requests.locator('#usage-request-log-panel tbody').textContent(), /DeepSeek/);
      await page.evaluate(() => window.__modelUsageResponseGate.release());
      await page.waitForFunction(() => window.__modelUsageResponseGate.released, undefined, {timeout});
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await requests.locator('#usage-request-log-panel tbody tr').count(), 1, '较旧请求记录覆盖了新筛选');
      assert.match(await requests.locator('#usage-request-log-panel tbody').textContent(), /DeepSeek/);
    } finally {
      await page.evaluate(() => {window.__modelUsageResponseGate.release(); window.__modelUsageResponseGate.restore(); delete window.__modelUsageResponseGate;});
    }
    await dashboard.getByRole('button', {name: '重置筛选', exact: true}).click();
    await rangeGroup.getByRole('radio', {name: '30 天', exact: true}).click();
    await waitTotals(page, 1250, 6);
    report.assertions.delayedListCannotOverwriteNewFilter = true;

    const metric = dashboard.getByLabel('趋势指标', {exact: true});
    const tokenButton = metric.getByRole('button', {name: 'Token', exact: true});
    const requestButton = metric.getByRole('button', {name: '调用次数', exact: true});
    assert.equal(await tokenButton.getAttribute('aria-pressed'), 'true');
    const points = dashboard.locator('.fr-stats-chart-bar');
    assert.equal(await points.count(), 30);
    const lastPoint = points.last();
    assert.match(await lastPoint.getAttribute('aria-label'), /200/);
    await lastPoint.click();
    const inspector = dashboard.locator('.fr-stats-chart-readout');
    assert.match(await inspector.textContent(), /200/);
    await points.first().focus();
    await points.first().press('Enter');
    assert.match(await inspector.textContent(), /0/);
    await points.first().press('End');
    assert.equal(await lastPoint.evaluate(button => button === document.activeElement), true);
    assert.match(await inspector.textContent(), /200/);
    await lastPoint.press('ArrowLeft');
    assert.equal(await points.nth(28).evaluate(button => button === document.activeElement), true);
    await points.nth(28).press('ArrowRight');
    assert.equal(await lastPoint.evaluate(button => button === document.activeElement), true);
    await requestButton.click();
    assert.equal(await requestButton.getAttribute('aria-pressed'), 'true');
    assert.equal(await tokenButton.getAttribute('aria-pressed'), 'false');
    await lastPoint.focus();
    assert.match(await lastPoint.getAttribute('aria-label'), /3/);
    assert.match(await inspector.textContent(), /3/);
    await capture(page, report, 'usage-trend-requests');
    await tokenButton.click();
    report.assertions.trendMetricsKeyboardAndExactInspector = true;

    await selectFilter(page, '服务', '月之暗面/Kimi');
    await selectFilter(page, '模型', 'kimi-k3');
    await rangeGroup.getByRole('radio', {name: '30 天', exact: true}).focus();
    await rangeGroup.getByRole('radio', {name: '30 天', exact: true}).press('Home');
    await waitTotals(page, 0, 0);
    await dashboard.getByText('当前筛选下没有调用记录', {exact: true}).waitFor({state: 'visible', timeout});
    await capture(page, report, 'usage-filtered-empty');
    await dashboard.getByRole('button', {name: '查看全部用量', exact: true}).click();
    await rangeGroup.getByRole('radio', {name: '30 天', exact: true}).click();
    await waitTotals(page, 1250, 6);
    assert.deepEqual((await dashboard.locator('.fr-stats-select-shell .el-select__placeholder').allTextContents()).map(text => text.trim()), ['全部 AI 服务', '全部模型']);
    report.assertions.filterEmptyResetAndRangeKeyboard = true;

    for (const theme of ['light', 'dark']) {
      await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), theme === 'dark');
      for (const width of [1440, 820, 390]) {
        await page.setViewportSize({width, height: 1000});
        await dashboard.scrollIntoViewIfNeeded();
        await page.evaluate(() => {const panel = document.querySelector('.settings-card'); if (panel) panel.scrollTop = 0;});
        const metrics = await layout(page);
        assertLayout(metrics);
        if (theme === 'dark') {
          const light = report.responsive.find(item => item.theme === 'light' && item.width === width);
          assert.notEqual(metrics.coverageBackground, light.coverageBackground, '暗色上报率提示条没有切换背景');
          const channels = metrics.coverageBackground.match(/[\d.]+/g)?.slice(0, 3).map(Number);
          assert.ok(channels?.length === 3 && Math.max(...channels) < 120, `暗色上报率提示背景过亮：${metrics.coverageBackground}`);
        }
        report.responsive.push({theme, ...metrics});
        report.focusChecks.push(await assertBackground(context, `${theme} ${width}px`));
        await capture(page, report, `usage-overview-${theme}-${width}`);
      }
    }
    await page.setViewportSize({width: 1440, height: 1000});
    await page.evaluate(() => document.documentElement.classList.remove('dark'));

    await seed(page, [event('usage-ui-unreported', 0, 'deepseek', 'deepseek-chat', {usageAvailability: 'unreported'})]);
    await waitTotals(page, 0, 1);
    assert.equal((await dashboard.locator('.fr-stats-kpi-value').first().textContent()).trim(), '—');
    assert.match(await readHintTooltip(page, dashboard.locator('[data-testid="usage-coverage-hint"]')), /0%/);
    assert.match(await dashboard.locator('.usage-composition-card').textContent(), /尚未返回/);
    assert.equal(await dashboard.locator('.usage-composition-row').count(), 0, '未上报不能伪装成零值构成');
    await capture(page, report, 'usage-unreported');
    await seed(page, [
      event('usage-ui-reported-error', 0, 'deepseek', 'deepseek-chat', {outcome: 'error', inputTokens: 10, outputTokens: 0, totalTokens: 10, statusCode: 500}),
      event('usage-ui-unreported-success', 0, 'deepseek', 'deepseek-chat', {usageAvailability: 'unreported'}),
    ]);
    await waitTotals(page, 10, 2);
    assert.match(await readHintTooltip(page, dashboard.locator('[data-testid="usage-coverage-hint"]')), /50%/);
    report.assertions.reportedFailureCoverageAndUnreportedBoundary = true;

    await seed(page, [event('usage-ui-reported-zero', 0, 'openai', 'gpt-5.6-luna', {inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0})]);
    await waitTotals(page, 0, 1);
    assert.equal((await dashboard.locator('.fr-stats-kpi-value').first().textContent()).trim(), '0');
    assert.match(await dashboard.locator('.usage-composition-card').textContent(), /已上报用量为 0 Token/);
    assert.equal(await dashboard.locator('[data-testid="usage-coverage-hint"]').count(), 0);
    await seed(page, [event('usage-ui-exact-large', 0, 'openai', 'gpt-5.6-luna', {inputTokens: 123456, outputTokens: 6543, totalTokens: 129999, cachedInputTokens: 1234})]);
    await waitTotals(page, 129999, 1);
    assert.match(await points.last().getAttribute('aria-label'), /129,999/);
    await points.last().focus();
    assert.match(await inspector.textContent(), /129,999/);
    report.assertions.reportedZeroAndExactLargeNumbers = true;

    await seed(page, [
      event('usage-writing', 0, 'openai', 'purpose-model', {purpose: 'writing', inputTokens: 1, outputTokens: 1, totalTokens: 2}),
      event('usage-reading', 0, 'openai', 'purpose-model', {purpose: 'reading', inputTokens: 1, outputTokens: 1, totalTokens: 2}),
    ]);
    await waitTotals(page, 4, 2);
    if (await requests.locator('.fr-stats-disclosure-trigger').getAttribute('aria-expanded') !== 'true') {
      await requests.locator('.fr-stats-disclosure-trigger').click();
    }
    for (const purpose of ['写作助手', '阅读理解']) {
      await selectFilter(page, '场景', purpose);
      await page.waitForFunction(() => document.querySelectorAll('#usage-request-log-panel tbody tr').length === 1, undefined, {timeout});
      assert.match(await requests.locator('#usage-request-log-panel tbody').textContent(), new RegExp(purpose));
    }
    await requests.getByRole('button', {name: '重置', exact: true}).click();
    await page.waitForFunction(() => document.querySelectorAll('#usage-request-log-panel tbody tr').length === 2, undefined, {timeout});
    report.assertions.writingReadingAndResetFilters = true;

    const paging = Array.from({length: 63}, (_, index) => event(`usage-ui-page-${index}`, 0, 'openai', `paging-model-${String(index).padStart(2, '0')}`, {
      startedAt: Date.now() - index * 1000, inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedInputTokens: 0,
    }));
    await seed(page, paging);
    await waitTotals(page, 126, 63);
    await selectFilter(page, '每页', '20');
    await page.waitForFunction(() => document.querySelectorAll('#usage-request-log-panel tbody tr').length === 20, undefined, {timeout});
    await requests.getByRole('spinbutton', {name: '跳转到页码', exact: true}).fill('4');
    await requests.getByRole('spinbutton', {name: '跳转到页码', exact: true}).press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('#usage-request-log-panel tbody tr').length === 3, undefined, {timeout});
    assert.match(await requests.locator('.fr-stats-pagination').textContent(), /4\s*\/\s*4/);
    assert.equal(await requests.getByRole('button', {name: '下一页', exact: true}).isDisabled(), true);
    await requests.locator('.fr-stats-log-footer').scrollIntoViewIfNeeded();
    await capture(page, report, 'usage-request-page-jump');
    const lastPageModels = await requests.locator('#usage-request-log-panel .fr-stats-entity-title small').allTextContents();
    assert.deepEqual(lastPageModels, ['paging-model-60', 'paging-model-61', 'paging-model-62']);
    await requests.getByRole('button', {name: '上一页', exact: true}).click();
    await page.waitForFunction(() => document.querySelectorAll('#usage-request-log-panel tbody tr').length === 20, undefined, {timeout});
    report.assertions.requestPagination = {events: 63, pageSize: 20, finalPageModels: lastPageModels};

    await seed(page, []);
    await waitTotals(page, 0, 0);
    await dashboard.getByText('还没有模型调用记录', {exact: true}).waitFor({state: 'visible', timeout});
    await capture(page, report, 'usage-empty');
    await seed(page, events);
    await rangeGroup.getByRole('radio', {name: '30 天', exact: true}).click();
    await waitTotals(page, 1250, 6);
    report.assertions.refreshAndEmpty = true;
    await dashboard.locator('.fr-stats-btn--quiet').click();
    const resetDialog = page.getByRole('alertdialog');
    await resetDialog.waitFor({state: 'visible', timeout});
    assert.equal(await page.locator('.settings-app').getAttribute('inert'), '');
    const cancelReset = resetDialog.getByRole('button', {name: '取消', exact: true});
    const confirmReset = resetDialog.getByRole('button', {name: '确认清除', exact: true});
    assert.equal(await cancelReset.evaluate(button => button === document.activeElement), true);
    await cancelReset.press('Shift+Tab');
    assert.equal(await confirmReset.evaluate(button => button === document.activeElement), true);
    await confirmReset.press('Tab');
    assert.equal(await cancelReset.evaluate(button => button === document.activeElement), true);
    await cancelReset.press('Escape');
    await resetDialog.waitFor({state: 'hidden', timeout});
    assert.equal(await page.locator('.settings-app').getAttribute('inert'), null);
    await dashboard.locator('.fr-stats-btn--quiet').click();
    await confirmReset.click();
    await waitTotals(page, 0, 0);
    await resetDialog.waitFor({state: 'hidden', timeout});
    assert.equal(await page.locator('.settings-app').getAttribute('inert'), null);
    assert.equal(await dashboard.locator('.fr-stats-btn--quiet').evaluate(button => button === document.activeElement), true);
    report.assertions.resetFocusTrapCancelAndClear = true;
    await seed(page, events);
    await rangeGroup.getByRole('radio', {name: '30 天', exact: true}).click();
    await waitTotals(page, 1250, 6);
    await page.evaluate(async () => {
      const stored = await chrome.runtime.sendMessage({type: 'configStorageRead', key: 'local:config'});
      if (!stored?.success || !stored.value) throw new Error(stored?.error || '读取英文 UI 测试配置基线失败');
      const response = await chrome.runtime.sendMessage({
        type: 'persistConfig', mode: 'patch', config: {uiLanguage: 'en-US', uiLanguageSetupCompleted: true},
        expected: {uiLanguage: stored.value.uiLanguage, uiLanguageSetupCompleted: stored.value.uiLanguageSetupCompleted},
        clientId: 'model-usage-ui-language-fixture', sequence: 1,
      });
      if (!response?.success) throw new Error(response?.error || '保存英文 UI 测试配置失败');
    });
    await page.reload({waitUntil: 'domcontentloaded', timeout});
    await dashboard.waitFor({state: 'visible', timeout});
    await dashboard.getByRole('radio', {name: '30 days', exact: true}).click();
    await waitTotals(page, 1250, 6);
    for (const label of ['Total tokens', 'Model calls', 'Prompt cache hit', 'Output speed', 'Usage trend', 'Token mix', 'By service & model']) {
      await dashboard.getByText(label, {exact: true}).first().waitFor({state: 'visible', timeout});
    }
    assert.equal((await dashboard.locator('.fr-stats-actions .fr-stats-btn').nth(1).textContent()).trim(), 'Refresh');
    await capture(page, report, 'usage-overview-en-US-1440');
    report.assertions.englishOverview = true;
    report.focusChecks.push(await assertBackground(context, 'completed'));
    assert.equal(report.consoleErrors.length, 0, '页面控制台有错误');
    assert.equal(report.contextConsoleErrors.length, 0, '浏览器上下文控制台有错误');
    report.caseCoverage = Object.keys(report.assertions).map(name => ({name, ok: true}));
    report.ok = true;
  } catch (error) {
    report.failure = {message: error.message, stack: error.stack};
    if (/测试 Edge 成为了前台应用/.test(error.message) && report.windowPlacement) report.windowPlacement.browserFrontmost = true;
    if (page && !page.isClosed()) await capture(page, report, 'failure').catch(() => {});
    throw error;
  } finally {
    try {
      await launched?.close();
      report.cleanup = {browserClosed: Boolean(launched)};
      assert.equal(fs.readFileSync(ownerFile, 'utf8'), owner);
      const current = fs.lstatSync(profileDir);
      assert.ok(current.dev === profileIdentity.dev && current.ino === profileIdentity.ino && !current.isSymbolicLink());
      fs.rmSync(profileDir, {recursive: true});
      report.cleanup.profileRemoved = !fs.existsSync(profileDir);
    } catch (error) {
      report.cleanupError = error.message;
      throw error;
    } finally {
      fs.writeFileSync(path.join(artifactsDir, 'report.json'), JSON.stringify(report, null, 2));
    }
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch(error => {
  process.stderr.write(`${error.stack || error}\n`);
  process.exitCode = 1;
});
