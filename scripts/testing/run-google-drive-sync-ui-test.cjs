'use strict';
const {guardBrowserClose} = require('./owned-browser-close.cjs');
/**
 * @file scripts/testing/run-google-drive-sync-ui-test.cjs
 * 文件职责：在临时 Edge 的后台可见窗口验证生产构建的加密同步页面与后台端口。
 * 主要内容：验证浏览器支持提示，再用虚构身份和 Drive HTTP 夹具覆盖同步、条件删除、账号切换与窄屏。
 * 模块边界：不连接真实 Google 账号，不读取日常 profile；报告只保存断言与虚构测试截图。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
function arg(name, fallback) {const index = process.argv.indexOf(`--${name}`); return index < 0 ? fallback : process.argv[index + 1];}
const extensionDir = path.resolve(arg('extension-dir', '.output/chrome-mv3'));
const artifactsDir = path.resolve(arg('artifacts-dir', '/private/tmp/fluentread-drive-sync-ui'));
const playwrightRoot = arg('playwright-root');
const helperPath = arg('focus-safe-helper', path.join(__dirname, 'focus-safe-browser.cjs'));
const browserPath = arg('browser-path', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
if (!playwrightRoot || !helperPath) throw new Error('必须显式指定 Playwright 和 focus-safe helper');
const {chromium} = require(path.join(playwrightRoot, 'playwright'));
const {launchFocusSafePersistentContext, newPageWithoutForeground, activateExtensionTabWithoutForeground} = require(helperPath);
const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
fs.mkdirSync(artifactsDir, {recursive: true});

async function main() {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluentread-drive-sync-profile-'));
    const report = {ok: false, evidence: 'production extension, isolated Edge, synthetic Chrome identity and Drive responses', extensionDir, launchMode: null, focusPolicy: null, windowPlacement: null, cases: [], consoleErrors: [], screenshots: []};
    let launched;
    let primaryError;
    function check(condition, label) {if (!condition) throw new Error(label); report.cases.push(label);}
    let launchAttempted = false;
    try {
        launchAttempted = true;
        launched = await launchFocusSafePersistentContext({chromium, profileDir, browserPath, headless: false, background: true, displayTarget: 'secondary', browserArgs: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`, '--no-first-run', '--no-default-browser-check'], viewport: {width: 1440, height: 1000}, timeout: 30_000});
        guardBrowserClose(launched, profileDir);
        report.launchMode = launched.launchMode; report.focusPolicy = launched.focusPolicy; report.windowPlacement = launched.windowPlacement;
        const {context} = launched;
        const worker = context.serviceWorkers().find(worker => worker.url().startsWith('chrome-extension://')) || await context.waitForEvent('serviceworker', {timeout: 30_000, predicate: worker => worker.url().startsWith('chrome-extension://')});
        const extensionId = new URL(worker.url()).host;
        check(extensionId === 'djnlaiohfaaifbibleebjggkghlmcpcj', 'public key keeps official extension ID');
        check(manifest.permissions.includes('identity') && JSON.stringify(manifest.oauth2.scopes) === JSON.stringify(['https://www.googleapis.com/auth/drive.appdata']), 'Chrome manifest requests only the single Drive application-data scope');
        const page = await newPageWithoutForeground(context, 30_000);
        page.on('pageerror', error => report.consoleErrors.push(error.message));
        page.on('console', message => {if (message.type() === 'error') report.consoleErrors.push(message.text());});
        const settingsUrl = `chrome-extension://${extensionId}/options.html#settings-data`;
        await page.goto(settingsUrl, {waitUntil: 'domcontentloaded'});
        await page.locator('button[data-section="settings-data"]').click();
        const card = page.locator('[data-testid="google-drive-sync"]');
        await card.waitFor({state: 'visible'});
        await page.locator('[data-testid="google-drive-sync-now"]').waitFor();
        check(await page.locator('[data-testid="google-drive-sync-now"]').isVisible(), 'Edge running Chrome build exposes Google Drive sync via web OAuth');

        // 验证桌面 Chromium 衍生浏览器（Dia/Edge 等）的 launchWebAuthFlow 请求参数与不支持环境提示。
        await worker.evaluate(() => {
            Object.defineProperty(navigator, 'userAgentData', {configurable: true, get: () => ({brands: [{brand: 'Chromium'}, {brand: 'Not A;Brand'}], mobile: false})});
            globalThis.__webAuthFixture = {urls: [], interactive: []};
            chrome.identity.launchWebAuthFlow = async ({url, interactive}) => {
                globalThis.__webAuthFixture.urls.push(url);
                globalThis.__webAuthFixture.interactive.push(interactive);
                const parsed = new URL(url);
                const state = parsed.searchParams.get('state');
                const redirectUri = parsed.searchParams.get('redirect_uri');
                return `${redirectUri}#state=${encodeURIComponent(state)}&access_token=fixture-web-token&token_type=Bearer&expires_in=3600&scope=${encodeURIComponent('https://www.googleapis.com/auth/drive.appdata')}`;
            };
            const originalFetch = globalThis.fetch.bind(globalThis);
            globalThis.__originalFetchForWebAuth = originalFetch;
            globalThis.fetch = async (input, init = {}) => {
                const url = new URL(String(input));
                if (url.hostname !== 'www.googleapis.com') return originalFetch(input, init);
                if (url.pathname === '/drive/v3/about') return new Response(JSON.stringify({user: {permissionId: 'web-account', emailAddress: 'dia-user@fixture.invalid'}}), {headers: {'content-type': 'application/json'}});
                if (url.pathname === '/drive/v3/files') return new Response(JSON.stringify({files: []}), {headers: {'content-type': 'application/json'}});
                throw new Error('unexpected web auth fixture endpoint');
            };
        });
        await page.locator('[data-testid="google-drive-sync-now"]').click();
        await page.locator('.drive-dialog').waitFor();
        const webAuthCheck = await worker.evaluate(() => {
            const url = new URL(globalThis.__webAuthFixture.urls[0]);
            return {
                origin: url.origin,
                pathname: url.pathname,
                clientId: url.searchParams.get('client_id'),
                redirectUri: url.searchParams.get('redirect_uri'),
                scope: url.searchParams.get('scope'),
                responseType: url.searchParams.get('response_type'),
                prompt: url.searchParams.get('prompt'),
                hasState: Boolean(url.searchParams.get('state')),
                interactive: globalThis.__webAuthFixture.interactive[0],
            };
        });
        check(webAuthCheck.origin === 'https://accounts.google.com'
            && webAuthCheck.pathname === '/o/oauth2/v2/auth'
            && webAuthCheck.clientId === '474699705334-vu0pakkjgblfe5kjji6eccoubaajm9l3.apps.googleusercontent.com'
            && webAuthCheck.redirectUri === 'https://djnlaiohfaaifbibleebjggkghlmcpcj.chromiumapp.org/google-drive'
            && webAuthCheck.scope === 'https://www.googleapis.com/auth/drive.appdata'
            && webAuthCheck.responseType === 'token'
            && webAuthCheck.prompt === 'select_account'
            && webAuthCheck.hasState
            && webAuthCheck.interactive === true, 'web OAuth launches Google consent with same-project web client and fixed redirect URI');
        await page.locator('.drive-dialog').getByText('dia-user@fixture.invalid', {exact: false}).waitFor();
        await page.locator('.drive-dialog').getByRole('button', {name: '取消', exact: true}).click();
        await page.locator('.drive-dialog').waitFor({state: 'hidden'});

        // 模拟不支持的环境（移动端），验证清晰提示且隐藏同步入口。
        await worker.evaluate(() => {
            if (globalThis.__originalFetchForWebAuth) globalThis.fetch = globalThis.__originalFetchForWebAuth;
            Object.defineProperty(navigator, 'userAgentData', {configurable: true, get: () => ({brands: [{brand: 'Chromium'}], mobile: true})});
        });
        await page.reload({waitUntil: 'domcontentloaded'});
        await card.getByText('Google Drive 同步仅支持桌面版 Chrome 及 Chromium 浏览器', {exact: false}).waitFor();
        check(await page.locator('[data-testid="google-drive-sync-now"]').count() === 0, 'unsupported mobile environment hides Google Drive sync action');

        // 夹具只修改本次临时 profile 的 worker，不授权或访问任何真实账号。
        await worker.evaluate(() => {
            Object.defineProperty(navigator, 'userAgent', {configurable: true, get: () => 'Chrome/142.0.0.0 fixture'});
            Object.defineProperty(navigator, 'userAgentData', {configurable: true, get: () => ({brands: [{brand: 'Google Chrome'}], mobile: false})});
            globalThis.__driveFixture = {content: null, version: 0, authorizations: 0, clears: 0, requests: 0, uploads: 0, removes: 0, networkFailure: false, etagMode: 'v3', accountId: 'fixture-account', email: 'tester@fixture.invalid'};
            chrome.identity.getAuthToken = async ({interactive, scopes}) => {
                if (JSON.stringify(scopes) !== JSON.stringify(['https://www.googleapis.com/auth/drive.appdata'])) throw new Error('fixture rejected extra OAuth scopes');
                if (interactive) globalThis.__driveFixture.authorizations++;
                return {token: 'fixture-identity-token', grantedScopes: globalThis.__driveFixture.scopes ?? scopes};
            };
            chrome.identity.removeCachedAuthToken = async () => undefined;
            chrome.identity.clearAllCachedAuthTokens = async () => {globalThis.__driveFixture.clears++;};
            const original = globalThis.fetch.bind(globalThis);
            globalThis.fetch = async (input, init = {}) => {
                const url = new URL(String(input));
                const state = globalThis.__driveFixture;
                const metadata = () => ({id: 'fixture-file', version: String(state.version), modifiedTime: '2026-10-02T00:00:00Z'});
                const json = (value,etag) => new Response(JSON.stringify(value), {headers: {'content-type': 'application/json',...(etag ? {etag} : {})}});
                if (url.hostname !== 'www.googleapis.com') return original(input, init);
                state.requests++;
                if (state.networkFailure) return new Response('fixture upstream failure', {status: 503});
                if (url.pathname === '/drive/v3/about' && url.searchParams.get('fields') === 'user(permissionId,emailAddress)') return json({user: {permissionId: state.accountId, ...(state.omitEmail ? {} : {emailAddress: state.email})}});
                if (init.method === 'DELETE' && /^\/drive\/v[23]\/files\/fixture-file$/u.test(url.pathname)) {
                    state.removes++;state.lastDeleteApi=url.pathname;state.lastDeleteMatch=init.headers['If-Match'];
                    if (!state.content) return new Response(null,{status:404});
                    if (state.failDelete || init.headers['If-Match'] !== `"v${state.version}"`) return new Response(null,{status:412});
                    state.content=null;return new Response(null,{status:204});
                }
                if (url.pathname.startsWith('/upload/drive/v3/files')) {
                    const body = String(init.body);
                    const marker = 'Content-Type: application/json\r\n\r\n';
                    const start = body.indexOf(marker) + marker.length;
                    const content = body.slice(start, body.indexOf('\r\n--', start));
                    const envelope = JSON.parse(content);
                    if (envelope.format !== 'fluentread-drive-encrypted' || !envelope.ciphertext) throw new Error('fixture rejected plaintext upload');
                    state.content = content; state.version++; state.uploads++;
                    return json(metadata(),`"v${state.version}"`);
                }
                if (url.pathname === '/drive/v3/files') return json({files: state.content ? [metadata()] : []});
                if (url.searchParams.get('alt') === 'media') return new Response(state.content);
                if (url.pathname === '/drive/v3/files/fixture-file') return json(metadata(),state.etagMode==='v3'?`"v${state.version}"`:undefined);
                if (url.pathname === '/drive/v2/files/fixture-file') return json({...metadata(),modifiedDate:'2026-10-02T00:00:00Z',...(state.etagMode==='v2'?{etag:`"v${state.version}"`}:{})});
                throw new Error('unexpected fixture Google endpoint');
            };
        });
        await page.reload({waitUntil: 'domcontentloaded'});
        await page.locator('[data-testid="google-drive-sync-now"]').waitFor();
        check(await worker.evaluate(() => globalThis.__driveFixture.authorizations === 0), 'opening settings never requests interactive authorization');
        check(await card.getByRole('button', {name: '立即与Google Drive同步', exact: true}).isVisible(), 'idle card has the immediate Google Drive sync action');
        check(!(await card.innerText()).includes('尚未连接') && await card.getByRole('button', {name: '断开连接', exact: true}).count() === 0, 'card has no persistent connection state or disconnect action');
        check(!(await card.innerText()).includes('固定应用口令') && !(await card.innerText()).includes('隐藏应用数据区'), 'card omits the two removed technical paragraphs');
        const disconnected = path.join(artifactsDir, 'sync-disconnected-desktop.png');
        await page.screenshot({path: disconnected}); report.screenshots.push(disconnected);
        if (process.argv.includes('--sensitive-only')) {
            const sensitive=page.locator('[data-testid="cloud-include-sensitive"]');
            const input=sensitive.locator('input[role="switch"]');
            const consent=page.locator('.cloud-consent-dialog');
            const preview=page.locator('.drive-dialog');
            async function expectOn(label) {check(await input.isChecked(),label);}
            await sensitive.click();await consent.waitFor();
            await page.locator('[data-testid="cloud-risk-acknowledgement"]').check();await page.locator('[data-testid="cloud-consent-confirm"]').click();await consent.waitFor({state:'hidden'});
            await page.locator('[data-testid="google-drive-sync-now"]').click();await preview.waitFor();
            check((await preview.locator('[data-testid="cloud-preview-scope"]').innerText()).includes('基础配置 + 敏感配置'),'Google preview uses the persisted sensitive scope');
            await page.locator('[data-testid="google-drive-confirm"]').click();await preview.waitFor({state:'hidden'});await expectOn('Google completion preserves sensitive preference');
            await page.locator('[data-testid="google-drive-sync-now"]').click();await preview.waitFor();
            await worker.evaluate(()=>{globalThis.__driveFixture.accountId='fixture-other';globalThis.__driveFixture.email='other@fixture.invalid';});
            await page.locator('[data-testid="google-drive-switch-account"]').click();await preview.getByText('other@fixture.invalid',{exact:false}).waitFor();
            check((await preview.locator('[data-testid="cloud-preview-scope"]').innerText()).includes('基础配置 + 敏感配置'),'Google account switch keeps the chosen scope');
            await preview.getByRole('button',{name:'取消',exact:true}).click();await preview.waitFor({state:'hidden'});await expectOn('Google cancellation preserves sensitive preference');
            await worker.evaluate(()=>{globalThis.__driveFixture.networkFailure=true;});
            await page.locator('[data-testid="google-drive-sync-now"]').click();await card.locator('.drive-error').waitFor();await expectOn('Google preview failure preserves sensitive preference');
            await worker.evaluate(()=>{globalThis.__driveFixture.networkFailure=false;});
            await page.reload({waitUntil:'domcontentloaded'});await page.locator('button[data-section="settings-data"]').click();await input.waitFor({state:'attached'});await expectOn('Google settings reload restores sensitive preference');
            const persisted=path.join(artifactsDir,'google-sensitive-persisted-desktop.png');await page.screenshot({path:persisted});report.screenshots.push(persisted);
            await sensitive.click();await page.reload({waitUntil:'domcontentloaded'});await page.locator('button[data-section="settings-data"]').click();await input.waitFor({state:'attached'});check(!await input.isChecked(),'Google manual disabling remains off after reload');
            check(report.consoleErrors.length===0,'Google sensitive preference UI has no console errors');report.ok=true;return;
        }
        if (process.argv.includes('--delete-only')) {
            const deletion=page.locator('.cloud-delete-dialog');const sync=page.locator('.drive-dialog');
            const verification=deletion.locator('[data-testid="cloud-delete-verification"] input');
            const deleteButton=page.locator('[data-testid="cloud-delete-confirm"]');
            async function openDelete() {await page.locator('[data-testid="google-drive-delete-backup"]').click();await deletion.waitFor();}
            async function cancelDelete() {await page.locator('[data-testid="cloud-delete-cancel"]').click();await deletion.waitFor({state:'hidden'});}
            async function confirmDelete() {if (await verification.count()) await verification.fill('确定删除');await deleteButton.click();await deletion.waitFor({state:'hidden'});}
            async function shot(name) {
                await page.waitForFunction(()=>!document.querySelector('.el-message'),null,{timeout:6000});
                await page.evaluate(async()=>{await new Promise(requestAnimationFrame);await Promise.all(document.getAnimations().filter(animation=>animation.effect?.getComputedTiming().iterations!==Infinity).map(animation=>animation.finished.catch(()=>undefined)));});
                const target=path.join(artifactsDir,name+'.png');await page.screenshot({path:target});report.screenshots.push(target);
                const compact=page.locator('.cloud-compact-dialog:visible');
                if (await compact.count()) {const detail=path.join(artifactsDir,name+'-dialog.png');await compact.first().screenshot({path:detail});report.screenshots.push(detail);}
            }
            await openDelete();check((await deletion.innerText()).includes('没有云端备份'),'Google empty backup can finish without deleting');await confirmDelete();
            check(await worker.evaluate(()=>globalThis.__driveFixture.removes===0),'empty Google deletion makes no DELETE request');
            await page.locator('[data-testid="google-drive-sync-now"]').click();await sync.waitFor();await page.locator('[data-testid="google-drive-confirm"]').click();await sync.waitFor({state:'hidden'});
            await openDelete();check((await deletion.innerText()).includes('tester@fixture.invalid'),'Google deletion names the actual authorized account');
            check(await verification.inputValue()===''&&!(await deleteButton.isEnabled())&&(await deleteButton.innerText())==='删除备份','Google deletion starts with an empty confirmation field');
            check(await verification.getAttribute('placeholder')==='输入「确定删除」'&&await verification.getAttribute('aria-label')==='输入「确定删除」','Google confirmation field provides a concise accessible hint');
            check(await deletion.locator('[data-testid="cloud-delete-verification"]').evaluate(el=>Math.abs(el.querySelector('.el-input').getBoundingClientRect().width-el.getBoundingClientRect().width)<=1),'Google confirmation field fills the dialog content despite global settings width limits');
            check((await deletion.locator('[data-testid="cloud-delete-impact"]').innerText()).includes('确认后将从 Google Drive 删除当前云端备份'),'Google removal identifies the cloud service');
            check((await deletion.locator('[data-testid="cloud-delete-impact"]').innerText()).includes('仅删除云端备份，本机配置与密钥仍保留在当前设备。')&&await deletion.locator('.cloud-delete-instruction').innerText()==='请输入「确定删除」以确认删除。','Google deletion states cloud-only scope and a natural confirmation instruction');
            check(await deletion.locator('[data-testid="cloud-delete-phrase"]').innerText()==='确定删除'&&await deletion.locator('[data-testid="cloud-delete-phrase"]').evaluate(el=>Number(getComputedStyle(el).fontWeight)>=600),'Google confirmation phrase is visibly emphasized');
            check(await deletion.locator('[data-testid="cloud-delete-impact"] .cloud-delete-instruction').count()===1,'Google removal and confirmation requirement share one notice');
            await page.evaluate(async()=>{await Promise.all(document.getAnimations().filter(animation=>animation.effect?.getComputedTiming().iterations!==Infinity).map(animation=>animation.finished.catch(()=>undefined)));});
            const detailsToggle=deletion.locator('[data-testid="cloud-delete-details-toggle"]');const bounds=await deletion.boundingBox();const buttonBounds=await deleteButton.boundingBox();
            await detailsToggle.click();await page.locator('.cloud-delete-details').waitFor();check(JSON.stringify(await deletion.boundingBox())===JSON.stringify(bounds)&&JSON.stringify(await deleteButton.boundingBox())===JSON.stringify(buttonBounds),'Google details do not move or resize the dialog or delete button');await shot('cloud-delete-drive-details');await detailsToggle.click();await page.locator('.cloud-delete-details').waitFor({state:'hidden'});
            await shot('cloud-delete-drive-empty-field');
            await verification.fill('确认删除');check(!(await deleteButton.isEnabled()),'Google deletion rejects a different confirmation phrase');
            await verification.fill('确定删除');check(await deleteButton.isEnabled(),'Google deletion enables confirmation for the exact phrase');
            await verification.press('Enter');check(await deletion.isVisible()&&await worker.evaluate(()=>globalThis.__driveFixture.removes===0),'Google Enter in the field does not delete a backup');
            await shot('cloud-delete-drive-desktop');await cancelDelete();
            check(await worker.evaluate(()=>Boolean(globalThis.__driveFixture.content)&&globalThis.__driveFixture.removes===0),'Google cancel keeps cloud data');
            await openDelete();check(await verification.inputValue()===''&&!(await deleteButton.isEnabled()),'Google reopening clears the typed confirmation');await verification.fill('确定删除');await worker.evaluate(()=>{globalThis.__driveFixture.email='other@fixture.invalid';globalThis.__driveFixture.accountId='fixture-other';});
            await page.locator('[data-testid="google-drive-delete-switch-account"]').click();await deletion.getByText('other@fixture.invalid',{exact:true}).waitFor();
            check(await verification.inputValue()===''&&!(await deleteButton.isEnabled()),'changing Google account requires a new typed confirmation');
            check(await worker.evaluate(()=>globalThis.__driveFixture.removes===0),'changing deletion account only opens a fresh preview');await cancelDelete();
            await worker.evaluate(()=>{globalThis.__driveFixture.email='tester@fixture.invalid';globalThis.__driveFixture.accountId='fixture-account';});
            await openDelete();await worker.evaluate(()=>{globalThis.__driveFixture.version++;});await confirmDelete();await card.getByText('云端备份已变化',{exact:false}).waitFor();
            check(await worker.evaluate(()=>Boolean(globalThis.__driveFixture.content)&&globalThis.__driveFixture.removes===0),'Google version drift does not delete the new backup');
            await worker.evaluate(()=>{globalThis.__driveFixture.etagMode='none';});await openDelete();check(await page.locator('[data-testid="cloud-delete-unsupported"]').isVisible()&&!(await page.locator('[data-testid="cloud-delete-confirm"]').isEnabled()),'Google missing strong version shows management guidance');await cancelDelete();
            await worker.evaluate(()=>{globalThis.__driveFixture.etagMode='v2';globalThis.__driveFixture.content='unreadable backup';globalThis.__driveFixture.version++;});
            await openDelete();await verification.fill('确定删除');check(await deleteButton.isEnabled(),'Google unreadable backup is deletable using matching v2 ETag after typed confirmation');
            await page.setViewportSize({width:390,height:900});check(await deletion.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'Google deletion dialog fits narrow screens');await shot('cloud-delete-drive-mobile');
            const before=await page.evaluate(async()=>({config:(await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:config'})).value,credentials:(await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:credentials'})).value}));await confirmDelete();
            const after=await page.evaluate(async()=>({config:(await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:config'})).value,credentials:(await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:credentials'})).value}));
            check(JSON.stringify(before)===JSON.stringify(after),'Google deletion keeps real local configuration and credentials');
            check(await worker.evaluate(()=>!globalThis.__driveFixture.content&&globalThis.__driveFixture.lastDeleteApi==='/drive/v2/files/fixture-file'&&globalThis.__driveFixture.lastDeleteMatch===`"v${globalThis.__driveFixture.version}"`),'Google deletes through the same v2 API with If-Match');
            check(!(await card.innerText()).includes('上次同步'),'Google successful deletion clears account and sync record');
            await openDelete();await confirmDelete();check(await worker.evaluate(()=>globalThis.__driveFixture.removes===1),'Google repeated absent deletion is harmless');
            check(report.consoleErrors.length===0,'Google deletion has no console errors');report.ok=true;return;
        }
        const initialClears = await worker.evaluate(() => globalThis.__driveFixture.clears);
        await worker.evaluate(() => {globalThis.__driveFixture.scopes = ['email'];});
        await page.locator('[data-testid="google-drive-sync-now"]').click();
        await card.getByText('允许访问配置数据', {exact: false}).waitFor();
        check(await worker.evaluate(() => globalThis.__driveFixture.uploads === 0 && globalThis.__driveFixture.requests === 0), 'missing Drive permission blocks all Google data requests and writes');
        check(await worker.evaluate(initial => globalThis.__driveFixture.clears === initial + 1, initialClears), 'partial authorization failure clears the identity cache');
        await worker.evaluate(() => {delete globalThis.__driveFixture.scopes;});
        await page.locator('[data-testid="google-drive-sync-now"]').click();
        await page.locator('.el-dialog').waitFor();
        check(await worker.evaluate(() => globalThis.__driveFixture.authorizations === 2), 'retry opens preview with one new authorization');
        check(await card.getByRole('button', {name: '立即与Google Drive同步', exact: true}).count() === 1, 'active transaction keeps the same immediate sync action');
        check(await card.locator('input[type="password"]').count() === 0, 'connected account never asks for a passphrase');
        check(await worker.evaluate(() => globalThis.__driveFixture.uploads === 0), 'preview has no cloud write');
        check(await page.locator('.el-dialog input[type="password"]').count() === 0, 'first upload needs no passphrase confirmation');
        check(await page.locator('[data-testid="google-drive-confirm"]').isEnabled(), 'first upload is ready after explicit preview');
        await page.locator('[data-testid="google-drive-confirm"]').click();
        await page.getByText('Google Drive 配置同步完成', {exact: true}).waitFor();
        await page.locator('.el-dialog').waitFor({state: 'hidden'});
        check(await worker.evaluate(() => {const state = globalThis.__driveFixture; return state.uploads === 1 && !state.content.includes('FluentReadEncryption') && !state.content.includes('fixture-identity-token');}), 'upload contains encryption envelope only');
        check(await worker.evaluate(initial => globalThis.__driveFixture.clears === initial + 2, initialClears), 'successful sync automatically clears authorization');
        check(await card.getByRole('button', {name: '断开连接', exact: true}).count() === 0 && !(await card.innerText()).includes('tester@fixture.invalid'), 'completed card shows sync history without a connected account');

        await worker.evaluate(() => {globalThis.__driveFixture.omitEmail = true;});
        await page.locator('[data-testid="google-drive-sync-now"]').click();
        await page.locator('.el-dialog').waitFor();
        check(await page.locator('.drive-preview-account').innerText() === '本次同步使用您在 Google 中选择的账号。', 'Drive-only authorization still supports preview when Google omits email');
        await page.locator('.el-dialog').getByRole('button', {name: '取消', exact: true}).click();
        await page.locator('.el-dialog').waitFor({state: 'hidden'});
        await worker.evaluate(() => {delete globalThis.__driveFixture.omitEmail;});

        // 使用现有可信配置保存端口修改虚构凭据与语言，验证真实配置存储恢复。
        async function savePatch(patch, sequence) {
            const response = await page.evaluate(async ({patch, sequence}) => {
                const current = await chrome.runtime.sendMessage({type: 'configStorageRead', key: 'local:config'});
                const credentials = await chrome.runtime.sendMessage({type: 'configStorageRead', key: 'local:credentials'});
                const complete = {...current.value, ...credentials.value};
                return chrome.runtime.sendMessage({type: 'persistConfig', mode: 'replace', config: {...complete, ...patch}, clientId: 'fixture-drive-ui', sequence});
            }, {patch, sequence});
            check(response.success === true, `real background config persistence ${sequence}${response.success ? '' : `: ${response.error}`}`);
        }
        await savePatch({to: 'fr', token: {openai: 'fixture-private-api-key'}, apiKeys: {openai: ['fixture-private-api-key']}, customBody: {openai: '{"auth":"fixture-private-body"}'}, proxy: {openai: 'https://fixture.invalid/?key=fixture-private-url'}}, 1);
        await page.locator('[data-testid="google-drive-sync-now"]').click();
        await page.locator('.drive-change').first().waitFor();
        check(await worker.evaluate(() => globalThis.__driveFixture.authorizations === 4), 'each new sync transaction gets one authorization');
        const dialog = page.locator('.el-dialog');
        check(!(await dialog.innerText()).includes('fixture-private'), 'preview masks private keys, bodies and URLs');
        await dialog.getByText('本机 → 云端', {exact: true}).click();
        await dialog.locator('.el-radio-button.is-active').filter({hasText: '本机 → 云端'}).waitFor();
        await page.waitForTimeout(350);
        check(await dialog.getByRole('radio', {name: '本机 → 云端', exact: true}).isChecked(), 'upload direction has checked radio state');
        const previewShot = path.join(artifactsDir, 'encrypted-sync-preview.png');
        await page.screenshot({path: previewShot}); report.screenshots.push(previewShot);
        await page.locator('[data-testid="google-drive-confirm"]').click();
        await page.getByRole('button', {name: '确认替换', exact: true}).click();
        await page.locator('.el-dialog').waitFor({state: 'hidden'});
        check(await worker.evaluate(() => !globalThis.__driveFixture.content.includes('fixture-private')), 'complete credentials remain opaque in cloud fixture');
        check(await worker.evaluate(async () => {
            const envelope = JSON.parse(globalThis.__driveFixture.content);
            const decode = value => Uint8Array.from(atob(value), char => char.charCodeAt(0));
            const material = await crypto.subtle.importKey('raw', new TextEncoder().encode('FluentReadEncryption'), 'PBKDF2', false, ['deriveKey']);
            const key = await crypto.subtle.deriveKey({name: 'PBKDF2', hash: 'SHA-256', iterations: envelope.iterations, salt: decode(envelope.salt)}, material, {name: 'AES-GCM', length: 256}, false, ['decrypt']);
            const plaintext = await crypto.subtle.decrypt({name: 'AES-GCM', iv: decode(envelope.iv), additionalData: new TextEncoder().encode('fluentread-drive-encrypted:1:PBKDF2:SHA-256:600000:AES-256-GCM'), tagLength: 128}, key, decode(envelope.ciphertext));
            const text = new TextDecoder().decode(plaintext);
            return ['fixture-private-api-key', 'fixture-private-body', 'fixture-private-url'].every(value => text.includes(value));
        }), 'supplied application passphrase decrypts the complete uploaded fixture');
        await savePatch({to: 'de', token: {}, apiKeys: {}, customBody: {}, proxy: {}}, 2);
        await worker.evaluate(() => {
            const state = globalThis.__driveFixture;
            state.originalContent = state.content;
            const envelope = JSON.parse(state.content);
            envelope.ciphertext = (envelope.ciphertext[0] === 'A' ? 'B' : 'A') + envelope.ciphertext.slice(1);
            state.content = JSON.stringify(envelope);
        });
        await page.locator('[data-testid="google-drive-sync-now"]').click();
        await card.getByText('同步文件无法解密', {exact: false}).waitFor();
        check((await page.evaluate(() => chrome.runtime.sendMessage({type: 'configStorageRead', key: 'local:config'}))).value.to === 'de', 'corrupted cloud file leaves local configuration unchanged');
        check(await worker.evaluate(initial => globalThis.__driveFixture.clears === initial + 5, initialClears), 'failed preview automatically clears authorization');
        await worker.evaluate(() => {globalThis.__driveFixture.content = globalThis.__driveFixture.originalContent;});
        await page.locator('[data-testid="google-drive-sync-now"]').click();
        await dialog.getByText('云端 → 本机', {exact: true}).click();
        check(await dialog.getByRole('radio', {name: '云端 → 本机', exact: true}).isChecked(), 'download direction has checked radio state');
        await page.locator('[data-testid="google-drive-confirm"]').click();
        await page.getByRole('button', {name: '确认替换', exact: true}).click();
        await page.locator('.el-dialog').waitFor({state: 'hidden'});
        const restored = await page.evaluate(() => chrome.runtime.sendMessage({type: 'configStorageRead', key: 'local:credentials'}));
        check(JSON.stringify(restored.value).includes('fixture-private-api-key'), 'download restores full credentials through real storage');
        check((await page.evaluate(() => chrome.runtime.sendMessage({type: 'configStorageRead', key: 'local:config'}))).value.to === 'fr', 'download restores cloud language');
        const hiddenState = await page.evaluate(() => chrome.runtime.sendMessage({type: 'configStorageRead', key: 'local:googleDriveEncryptedSyncState'}));
        check(hiddenState.success === false, 'private sync state is excluded from public storage proxy');
        const beforeCancel = await worker.evaluate(() => ({clears: globalThis.__driveFixture.clears, uploads: globalThis.__driveFixture.uploads}));
        await page.locator('[data-testid="google-drive-sync-now"]').click();
        await dialog.waitFor({state: 'visible'});
        await dialog.getByRole('button', {name: '取消', exact: true}).click();
        await dialog.waitFor({state: 'hidden'});
        check(await worker.evaluate(before => globalThis.__driveFixture.clears === before.clears + 1 && globalThis.__driveFixture.uploads === before.uploads, beforeCancel), 'cancel ends authorization without a cloud write');
        const closingPage = await newPageWithoutForeground(context, 30_000);
        await closingPage.goto(settingsUrl, {waitUntil: 'domcontentloaded'});
        await closingPage.locator('button[data-section="settings-data"]').click();
        await closingPage.locator('[data-testid="google-drive-sync-now"]').click();
        await closingPage.locator('.el-dialog').waitFor({state: 'visible'});
        const beforeClose = await worker.evaluate(() => globalThis.__driveFixture.clears);
        const closingTabId = await closingPage.evaluate(async () => (await chrome.tabs.getCurrent()).id);
        await worker.evaluate(tabId => chrome.tabs.remove(tabId), closingTabId);
        for (let retry = 0; retry < 30 && await worker.evaluate(() => globalThis.__driveFixture.clears) === beforeClose; retry++) await page.waitForTimeout(100);
        check(await worker.evaluate(before => globalThis.__driveFixture.clears === before + 1, beforeClose), 'closing the options tab ends the pending authorization');
        const beforeReopen = await worker.evaluate(() => ({requests: globalThis.__driveFixture.requests, authorizations: globalThis.__driveFixture.authorizations}));
        await page.reload({waitUntil: 'domcontentloaded'});
        await page.locator('[data-testid="google-drive-sync-now"]').waitFor();
        check(await worker.evaluate(before => globalThis.__driveFixture.requests === before.requests && globalThis.__driveFixture.authorizations === before.authorizations, beforeReopen), 'reopening settings does not reconnect or contact Google');
        check(await card.locator('input[type="password"]').count() === 0, 'reopening settings still requires no passphrase');
        const screenshot = path.join(artifactsDir, 'encrypted-sync-desktop.png');
        await page.screenshot({path: screenshot}); report.screenshots.push(screenshot);
        await page.locator('button[data-section="settings-general"]').click();
        await page.locator('button[data-section="settings-data"]').click();
        await page.locator('[data-testid="google-drive-sync-now"]').waitFor();
        check(await card.locator('input[type="password"]').count() === 0, 'returning to backup panel requires no passphrase');
        await page.setViewportSize({width: 390, height: 900});
        await activateExtensionTabWithoutForeground(context, page);
        check(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), '390px settings has no horizontal overflow');
        const mobile = path.join(artifactsDir, 'encrypted-sync-mobile.png');
        await page.screenshot({path: mobile}); report.screenshots.push(mobile);
        await savePatch({uiLanguage: 'en-US', uiLanguageSetupCompleted: true}, 3);
        await page.reload({waitUntil: 'domcontentloaded'});
        await card.getByRole('heading', {name: 'Google Drive configuration sync', exact: true}).waitFor();
        check(await card.getByRole('button', {name: 'Sync with Google Drive now', exact: true}).isVisible(), 'English sync controls are translated');
        check(!(await card.innerText()).match(/[\u3400-\u9fff]/u), 'English sync card contains no Chinese source copy');
        check(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), '390px English settings has no horizontal overflow');
        const english = path.join(artifactsDir, 'encrypted-sync-english-mobile.png');
        await page.screenshot({path: english}); report.screenshots.push(english);
        check(report.consoleErrors.length === 0, 'no settings console errors');
        report.ok = true;
    } catch (error) {
        primaryError = error;
        throw error;
    } finally {
        const cleanupErrors = [];
        const cleanup = async (resource, release) => {
          try { await release(); } catch (error) {
            cleanupErrors.push(error);
            (report.cleanupErrors ||= []).push({resource, error: String(error.stack || error)});
            report.ok = false;
            process.exitCode = 1;
            console.error(`Cleanup failed (${resource}):`, error);
          }
        };
        let browserClosed = false;
        await cleanup('browser', async () => { if (launched) { await launched.close(); browserClosed = true; } });
        await cleanup('profile', () => {
          if (!profileDir) return;
          if (browserClosed) fs.rmSync(profileDir, {recursive: true, force: true});
          else if (!launchAttempted) {
            try { fs.rmdirSync(profileDir); } catch (error) {
              // 未尝试启动浏览器时，仅移除初始空目录。
              if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
            }
          }
        });
        await cleanup('report', () => { fs.writeFileSync(path.join(artifactsDir, 'report.json'), JSON.stringify(report, null, 2)); });
        if (cleanupErrors.length && !primaryError) throw cleanupErrors[0];
    }
    console.log(JSON.stringify(report, null, 2));
}
main().catch(error => {console.error(error.message); process.exitCode = 1;});
