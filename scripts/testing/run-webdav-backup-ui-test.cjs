'use strict';
const {guardBrowserClose} = require('./owned-browser-close.cjs');
/**
 * @file scripts/testing/run-webdav-backup-ui-test.cjs
 * 文件职责：在不抢焦点的临时 Edge 中验证生产扩展的 WebDAV 配置云备份。
 * 主要内容：真实本机 HTTP 夹具、左下连接入口与旧备份恢复专项、同步范围、密文保存、版本保护、删除加载反馈、无 ETag 同步与删除兼容专项、七语言与窄屏。
 * 模块边界：不操作日常 profile 或真实账号；服务器与凭据均为本次测试创建，报告不包含配置正文。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createServer} = require('node:http');
const {randomBytes, pbkdf2Sync, createCipheriv} = require('node:crypto');
function arg(name, fallback) {const index = process.argv.indexOf(`--${name}`); return index < 0 ? fallback : process.argv[index + 1];}
const extensionDir = path.resolve(arg('extension-dir', '.output/chrome-mv3'));
const artifactsDir = path.resolve(arg('artifacts-dir', '/private/tmp/fluentread-webdav-ui'));
const playwrightRoot = arg('playwright-root');
const helperPath = arg('focus-safe-helper', path.join(__dirname, 'focus-safe-browser.cjs'));
if (!playwrightRoot || !helperPath) throw new Error('必须显式指定 Playwright 与 focus-safe helper');
const {chromium} = require(path.join(playwrightRoot, 'playwright'));
const {launchFocusSafePersistentContext, newPageWithoutForeground, activateExtensionTabWithoutForeground} = require(helperPath);
async function main() {
    fs.mkdirSync(artifactsDir, {recursive:true});
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluentread-webdav-profile-'));
    const state = {content:null, version:0, folder:false, failPut:false, failDelete:false, etagMode:'prop', calls:[]};
    const expected = 'Basic '+Buffer.from('fixture-user:fixture-app-password').toString('base64');
    const report = {ok:false,evidence:'real extension and fetch to a local WebDAV HTTP fixture',extensionDir,buildKind:extensionDir.endsWith('-dev')?'development':'production',launchMode:null,focusPolicy:null,windowPlacement:null,cases:[],consoleErrors:[],screenshots:[]};
    let launched, server, primaryError;
    const check = (condition,label) => {if (!condition) throw new Error(label); report.cases.push(label);};
    let launchAttempted = false;
    try {
        server = createServer(async (req,res) => {
        state.calls.push({method:req.method,url:req.url,match:req.headers['if-match']});
        if (state.nextReadDelay && ['GET','PROPFIND','HEAD'].includes(req.method)) {const delay=state.nextReadDelay;state.nextReadDelay=0;await new Promise(resolve=>setTimeout(resolve,delay));}
        if (state.failRead) {res.writeHead(503).end();return;}
        if (![expected,'Basic '+Buffer.from('fixture-other:fixture-app-password').toString('base64')].includes(req.headers.authorization)) {res.writeHead(401).end(); return;}
        if (req.method === 'PROPFIND' && (req.url === '/dav/' || req.url === '/dav/FluentRead/')) {
            if (req.url === '/dav/FluentRead/' && !state.folder) {res.writeHead(404).end(); return;}
            res.writeHead(207, {'Content-Type':'application/xml'}).end(`<d:multistatus xmlns:d = "DAV:"><d:response xmlns:p="DAV:"><p:href>${req.url}</p:href><p:propstat><p:prop><p:resourcetype><p:collection/></p:resourcetype></p:prop><p:status><![CDATA[HTTP/1.1 200 OK]]></p:status></p:propstat></d:response></d:multistatus>`); return;
        }
        if (req.method === 'MKCOL' && req.url === '/dav/FluentRead/') {res.writeHead(state.folder ? 405 : 201).end(); state.folder=true; return;}
        if (req.url !== '/dav/FluentRead/fluentread-config.encrypted.json') {res.writeHead(404).end(); return;}
        if (req.method === 'PROPFIND') {res.writeHead(207, {'Content-Type':'application/xml'}).end(`<multistatus xmlns="DAV:"><response xmlns:p = "DAV:"><p:href>${req.url}</p:href><p:propstat><p:prop>${state.etagMode==='prop'?`<p:getetag>&#34;v${state.version}&#x22;</p:getetag>`:''}</p:prop><p:status><![CDATA[HTTP/1.1 200 OK]]></p:status></p:propstat></response></multistatus>`);return;}
        if (req.method === 'HEAD') {res.writeHead(200,state.etagMode==='head'?{ETag:`"v${state.version}"`}:{}).end();return;}
        if (req.method === 'GET') {if (!state.content) res.writeHead(state.folder ? 404 : 409).end(); else if (req.headers['if-match'] && req.headers['if-match'] !== `"v${state.version}"`) res.writeHead(412).end(); else res.writeHead(200).end(state.content); return;}
        if (req.method === 'DELETE') {
            if (state.deleteDelay) await new Promise(resolve=>setTimeout(resolve,state.deleteDelay));
            if (!state.content) {res.writeHead(404).end();return;}
            if (state.failDelete || req.headers['if-match'] !== '*' && req.headers['if-match'] !== `"v${state.version}"`) {res.writeHead(412).end();return;}
            state.content=null;res.writeHead(204).end();return;
        }
        if (req.method === 'PUT') {
            if (state.failPut || (req.headers['if-none-match'] === '*' && state.content) || (req.headers['if-match'] === '*' && !state.content) || (req.headers['if-match'] && req.headers['if-match'] !== '*' && req.headers['if-match'] !== `"v${state.version}"`)) {res.writeHead(412).end(); return;}
            const chunks=[]; for await (const chunk of req) chunks.push(Buffer.from(chunk));
            state.content=Buffer.concat(chunks).toString(); state.version++; res.writeHead(201).end(); return;
        }
        res.writeHead(405).end();
    });
        await new Promise((resolve,reject) => {server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
        const url=`http://127.0.0.1:${server.address().port}/dav/`;
        launchAttempted = true;
        launched=await launchFocusSafePersistentContext({chromium,profileDir,browserPath:'/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',headless:false,background:true,displayTarget:'secondary',browserArgs:[`--disable-extensions-except=${extensionDir}`,`--load-extension=${extensionDir}`,'--no-first-run','--no-default-browser-check'],viewport:{width:1440,height:1000},timeout:30000});
        guardBrowserClose(launched, profileDir);
        report.launchMode=launched.launchMode; report.focusPolicy=launched.focusPolicy; report.windowPlacement=launched.windowPlacement;
        const {context}=launched;
        const worker=context.serviceWorkers().find(w => w.url().startsWith('chrome-extension://')) || await context.waitForEvent('serviceworker',{timeout:30000});
        const id=new URL(worker.url()).host;
        const page=await newPageWithoutForeground(context,30000);
        page.on('pageerror',e => report.consoleErrors.push(e.message));
        page.on('console',message => {if (message.type()==='error' || message.text().includes('Failed to resolve component')) report.consoleErrors.push(message.text());});
        const settingsUrl=`chrome-extension://${id}/options.html#settings-data`;
        await page.goto(settingsUrl,{waitUntil:'domcontentloaded'});
        let sequence=0;
        async function savePatch(patch) {
            const result=await page.evaluate(async ({patch,sequence}) => {
                const current=await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:config'});
                const credentials=await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:credentials'});
                return chrome.runtime.sendMessage({type:'persistConfig',mode:'replace',config:{...current.value,...credentials.value,...patch},clientId:'fixture-webdav-ui',sequence});
            },{patch,sequence:++sequence});
            check(result.success===true,`production configuration persistence ${sequence}`);
        }
        async function navigate() {const navigation=page.locator('button[data-section="settings-data"]');if (await navigation.isVisible()) await navigation.click();await page.locator('[data-testid="cloud-config-backup"]').waitFor();}
        async function shot(name) {
            await page.waitForTimeout(200);await page.waitForFunction(()=>!document.querySelector('.el-message'),null,{timeout:6000});
            const target=path.join(artifactsDir,name+'.png');await page.screenshot({path:target,animations:'disabled'});report.screenshots.push(target);
            const compact=page.locator('.cloud-compact-dialog:visible');
            if (await compact.count()) {const detail=path.join(artifactsDir,name+'-dialog.png');await compact.first().screenshot({path:detail,animations:'disabled'});report.screenshots.push(detail);}
        }
        const writes=() => state.calls.filter(c => ['PUT','MKCOL'].includes(c.method)).length;
        await savePatch({uiLanguage:'zh-CN',uiLanguageSetupCompleted:true,token:{openai:'fixture-private-key'},apiKeys:{openai:['fixture-private-key']},customBody:{openai:'{"auth":"fixture-private-body"}'},to:'fr'});
        await page.reload({waitUntil:'domcontentloaded'}); await navigate();
        const card=page.locator('[data-testid="cloud-config-backup"]');
        check(await card.getByRole('heading',{name:'云备份',exact:true}).isVisible(),'Google Drive and WebDAV share one cloud backup heading');
        await page.locator('[data-testid="cloud-method-webdav"]').check();
        if (process.argv.includes('--restore-setup-only')) {
            report.suite='legacy-settings-restore-and-webdav-actions';
            for (const width of [1440,390]) {
                await page.setViewportSize({width,height:1000});
                const layout=await page.locator('[data-testid="webdav-setup"]').evaluate(el=>{
                    const button=el.getBoundingClientRect(),connection=document.querySelector('.webdav-connection').getBoundingClientRect();
                    return {
                        inActions:Boolean(el.closest('.drive-actions')),
                        primary:el.classList.contains('el-button--primary'),
                        left:button.left,
                        connectionLeft:connection.left,
                        top:button.top,
                        connectionBottom:connection.bottom,
                        hasScope:Boolean(document.querySelector('[data-testid="cloud-sync-scope"]')),
                        hasE2ee:Boolean(document.querySelector('[data-testid="cloud-e2ee-section"]')),
                        hasFallbackRecord:Boolean(document.querySelector('.drive-record')),
                        overflow:document.documentElement.scrollWidth>innerWidth,
                    };
                });
                check(layout.inActions&&layout.primary&&Math.abs(layout.left-layout.connectionLeft)<2&&layout.top>=layout.connectionBottom&&!layout.hasScope&&!layout.hasE2ee&&!layout.hasFallbackRecord&&!layout.overflow,`unconfigured WebDAV hides sync toggles/redundant hint and shows one primary setup button below guidance at left: ${width}px`);
                check(await page.locator('[data-testid="webdav-setup"]').count()===1&&await page.locator('[data-testid="webdav-sync-now"]').count()===0,'unconfigured state offers setup directly');
                await shot(`webdav-setup-left-${width}`);
            }
            await page.setViewportSize({width:1440,height:1000});
        }
        await page.locator('[data-testid="webdav-setup"]').click();
        const setup=page.locator('.webdav-settings-dialog');await setup.waitFor();
        await page.locator('#webdav-url').fill(url);await page.locator('#webdav-username').fill('fixture-user');await page.locator('#webdav-password').fill('wrong-fixture');
        check(!(await page.locator('[data-testid="webdav-test"]').isEnabled()),'HTTP requires explicit acknowledgement before requests');
        await setup.locator('input[type="checkbox"]').check();
        await page.locator('[data-testid="webdav-test"]').click();await setup.getByText('账号或应用密码不正确',{exact:false}).waitFor();
        check(writes()===0,'wrong credentials and connection test make no cloud writes');
        await page.locator('#webdav-password').fill('fixture-app-password');await page.locator('[data-testid="webdav-test"]').click();
        await setup.getByText('连接测试通过',{exact:false}).waitFor();check(writes()===0,'successful connection test is read only');
        await shot('webdav-connection-desktop');
        await page.locator('[data-testid="webdav-save"]').click();await setup.waitFor({state:'hidden'});
        await page.locator('[data-testid="webdav-sync-now"]').waitFor();check(writes()===0,'saving connection does not create a backup');
        await page.locator('[data-testid="webdav-setup"]').click();await setup.waitFor();
        check(await page.locator('#webdav-password').inputValue()==='','saved app password is not returned to form');
        await setup.getByRole('button',{name:'取消',exact:true}).click();await setup.waitFor({state:'hidden'});
        for (const key of ['local:webdavBackupConnection','local:webdavEncryptedSyncState']) {
            const result=await page.evaluate(key => chrome.runtime.sendMessage({type:'configStorageRead',key}),key);
            check(result.success===false,`${key} is inaccessible through generic configuration proxy`);
        }
        const dialog=page.locator('.drive-dialog');
        async function chooseIntent(direction) {if (await page.locator('[data-testid="webdav-back"]').count()) await page.locator('[data-testid="webdav-back"]').click(); if (direction==='merge') await page.locator('[data-testid="webdav-direction-merge"]').click(); else {await page.locator(`[data-testid="webdav-direction-${direction}"]`).check();await page.locator('[data-testid="webdav-continue"]').click();}}
        if (process.argv.includes('--restore-setup-only')) {
            const ordinary={format:'fluentread-complete-config',version:2,scope:'settings',config:{on:true,display:1,from:'en',to:'de',freeTranslationOrder:['microsoft','deeplx','google','lingvaFree']}};
            const salt=randomBytes(16),iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',pbkdf2Sync('FluentReadEncryption',salt,600000,32,'sha256'),iv);
            cipher.setAAD(Buffer.from('fluentread-drive-encrypted:1:PBKDF2:SHA-256:600000:AES-256-GCM'));
            const ciphertext=Buffer.concat([cipher.update(JSON.stringify(ordinary),'utf8'),cipher.final(),cipher.getAuthTag()]);
            state.content=JSON.stringify({format:'fluentread-drive-encrypted',version:1,kdf:'PBKDF2-SHA256',iterations:600000,cipher:'AES-256-GCM',salt:salt.toString('base64'),iv:iv.toString('base64'),ciphertext:ciphertext.toString('base64')});
            state.folder=true;state.version=1;
            const original=state.content;
            const readLocal=()=>page.evaluate(async()=>({config:(await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:config'})).value,credentials:(await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:credentials'})).value}));
            const before=await readLocal();
            for (const sensitive of [false,true]) {
                if(sensitive) {
                    await page.locator('[data-testid="cloud-include-sensitive"]').click();
                    await page.locator('[data-testid="cloud-risk-acknowledgement"]').check();await page.locator('[data-testid="cloud-consent-confirm"]').click();
                    await page.locator('.cloud-consent-dialog').waitFor({state:'hidden'});
                    await savePatch({to:'fr'});
                }
                await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();
                check((await dialog.innerText()).includes(sensitive?'这份备份只有普通设置':'恢复'),'old scalar-list backup opens a real restore preview');
                await chooseIntent('download');await shot(`webdav-legacy-restore-sensitive-${sensitive}`);
                await page.locator('[data-testid="webdav-confirm"]').click();await dialog.waitFor({state:'hidden'});
                await page.reload({waitUntil:'domcontentloaded'});await navigate();
                const after=await readLocal();
                check(after.config.to==='de'&&JSON.stringify(after.config.freeTranslationOrder)===JSON.stringify(['microsoft','google']),`legacy settings restore and migrate retired services after reopening: sensitive=${sensitive}`);
                check(JSON.stringify(before.credentials)===JSON.stringify(after.credentials),'ordinary backup preserves every device credential');
                check(state.content===original&&writes()===0,'restore never overwrites cloud backup');
            }
            for (const language of ['zh-CN','en-US']) {
                await savePatch({uiLanguage:language});await page.reload({waitUntil:'domcontentloaded'});await navigate();
                for (const width of [1440,390]) {
                    await page.setViewportSize({width,height:1000});
                    check(await page.locator('[data-testid="webdav-setup"]').evaluate(el=>Boolean(el.closest('.drive-actions'))&&!el.closest('.webdav-record')&&el.getBoundingClientRect().right<=innerWidth),'configured connection settings stay in left action area');
                    check(await page.locator('[data-testid="webdav-sync-now"]').isVisible()&&await page.locator('[data-testid="webdav-setup"]').isVisible(),'sync and edit connection are both visible');
                    await shot(`webdav-actions-${language}-${width}`);
                }
            }
            await page.setViewportSize({width:1440,height:1000});await page.locator('[data-testid="cloud-method-google-drive"]').check();
            await card.getByText('Google Drive sync currently supports the Chrome extension',{exact:false}).waitFor();
            check(await page.locator('[data-testid="google-drive-sync-now"]').count()===0,'Edge keeps Google Drive unavailable with its existing Chrome-only explanation');
            report.googleDrive={browser:'Edge',scope:'unavailable-state UI only',liveOAuthVerified:false};
            await shot('google-drive-unavailable-desktop');
            check(report.consoleErrors.length===0,'restore and connection layout have no unhandled console errors');report.ok=true;return;
        }
        if (process.argv.includes('--delete-loading-only')) {
            const entry=page.locator('[data-testid="webdav-delete-backup"]');
            const deletion=page.locator('.cloud-delete-dialog');
            const confirm=page.locator('[data-testid="cloud-delete-confirm"]');
            let idleColor=await entry.evaluate(el=>getComputedStyle(el).color);
            async function expectLoading(button) {await button.locator('.is-loading').waitFor();check(await button.isDisabled()&&await button.getAttribute('aria-busy')==='true','pending delete entry spins and rejects duplicate clicks');check(await button.locator('.is-loading').evaluate(el=>getComputedStyle(el).animationName!=='none'),'loading icon has an active spinning animation');await button.evaluate(el=>Promise.all(el.getAnimations().filter(animation=>animation.effect?.getComputedTiming().iterations!==Infinity).map(animation=>animation.finished.catch(()=>undefined))));check(await button.evaluate(el=>getComputedStyle(el).color)===idleColor,'loading keeps the readable action color');}
            async function expectIdle() {await page.waitForFunction(()=>document.querySelector('[data-testid="webdav-delete-backup"]')?.getAttribute('aria-busy')==='false');check(await entry.isEnabled()&&await entry.locator('.is-loading').count()===0,'completion or failure restores the delete entry');}
            state.failRead=true;state.nextReadDelay=1200;
            await entry.click();await expectLoading(entry);
            const screenshot=path.join(artifactsDir,'cloud-delete-loading.png');await entry.screenshot({path:screenshot});report.screenshots.push(screenshot);
            await expectIdle();check(!(await deletion.isVisible()),'failed preparation keeps confirmation closed');state.failRead=false;
            await savePatch({theme:'dark'});await page.waitForFunction(()=>document.documentElement.classList.contains('dark'));
            await entry.evaluate(el=>Promise.all(el.getAnimations().filter(animation=>animation.effect?.getComputedTiming().iterations!==Infinity).map(animation=>animation.finished.catch(()=>undefined))));idleColor=await entry.evaluate(el=>getComputedStyle(el).color);
            state.folder=true;state.content='fixture backup';state.version++;
            state.nextReadDelay=1200;await entry.click();await expectLoading(entry);await deletion.waitFor();
            check(await entry.locator('.is-loading').count()===0,'completed preparation stops spinning while confirmation is open');
            await deletion.locator('[data-testid="cloud-delete-verification"] input').fill('确定删除');
            const before=await page.evaluate(async()=>({config:(await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:config'})).value,credentials:(await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:credentials'})).value}));
            state.deleteDelay=1500;await confirm.click();await expectLoading(entry);await confirm.locator('.is-loading').waitFor();check(await confirm.isDisabled(),'confirmed deletion spins in the dialog and blocks repeat submission');
            await deletion.waitFor({state:'hidden'});await expectIdle();
            const after=await page.evaluate(async()=>({config:(await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:config'})).value,credentials:(await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:credentials'})).value}));
            check(state.content===null&&state.calls.filter(call=>call.method==='DELETE').length===1,'one confirmed request removes the fixture backup');check(JSON.stringify(before)===JSON.stringify(after),'deletion preserves local settings and credentials');
            check(report.consoleErrors.length===0,'delete loading feedback has no console errors');report.ok=true;return;
        }
        if (process.argv.includes('--compatibility-only')) {
            report.suite='webdav-no-etag-sync-delete';state.etagMode='none';
            async function previewSync() {await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();}
            async function confirmSync() {await page.locator('[data-testid="webdav-confirm"]').click();await dialog.waitFor({state:'hidden'});}
            async function cancelSync() {await dialog.locator('.drive-footer-actions .el-button').first().click();await dialog.waitFor({state:'hidden'});}
            async function readLocal() {return page.evaluate(async()=>({config:(await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:config'})).value,credentials:(await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:credentials'})).value}));}
            await previewSync();await confirmSync();check(state.version===1&&state.content,'first backup works without ETag');
            const initialCloud=state.content;const initialLocal=await readLocal();
            await savePatch({to:'de'});await previewSync();
            check(await dialog.locator('[data-testid="webdav-sync-compatibility"]').isVisible(),'missing ETag explains concurrent access without limiting sync to restore');
            if(await page.locator('[data-testid="webdav-back"]').count()) await page.locator('[data-testid="webdav-back"]').click();
            check(await page.locator('[data-testid="webdav-direction-upload"]').isEnabled()&&await page.locator('[data-testid="webdav-direction-download"]').isEnabled()&&await page.locator('[data-testid="webdav-direction-merge"]').isEnabled(),'upload, restore and merge all remain available');
            await shot('webdav-compatibility-choose-desktop');await cancelSync();check(state.content===initialCloud&&state.version===1,'cancel leaves cloud backup intact');
            await previewSync();await chooseIntent('upload');await confirmSync();
            check(state.version===2&&state.content!==initialCloud&&state.calls.some(call=>call.method==='PUT'&&call.match==='*'),'modified local settings upload after content verification');
            await page.reload({waitUntil:'domcontentloaded'});await navigate();check((await readLocal()).config.to==='de','uploaded local setting survives reopening settings');
            await savePatch({to:'es'});await previewSync();await chooseIntent('download');await confirmSync();check((await readLocal()).config.to==='de'&&state.version===2,'cloud settings restore without writing cloud');
            await savePatch({from:'en'});await previewSync();await chooseIntent('merge');await confirmSync();check(state.version===3&&(await readLocal()).config.from==='en','merge writes local-only changes without ETag');
            await savePatch({to:'it'});await previewSync();await chooseIntent('upload');
            const cloud=state.content;const putCount=state.calls.filter(call=>call.method==='PUT').length;
            state.content=cloud+' ';await confirmSync();await card.getByText('云端配置已变化',{exact:false}).waitFor();check(state.content===cloud+' '&&state.calls.filter(call=>call.method==='PUT').length===putCount,'remote change after preview stops upload');state.content=cloud;
            const deletion=page.locator('.cloud-delete-dialog');const verification=deletion.locator('[data-testid="cloud-delete-verification"] input');
            async function openDelete() {await page.locator('[data-testid="webdav-delete-backup"]').click();await deletion.waitFor();}
            async function cancelDelete() {await page.locator('[data-testid="cloud-delete-cancel"]').click();await deletion.waitFor({state:'hidden'});}
            async function confirmDelete() {await verification.fill('确定删除');await page.locator('[data-testid="cloud-delete-confirm"]').click();await deletion.waitFor({state:'hidden'});}
            await openDelete();check(await deletion.locator('[data-testid="webdav-delete-compatibility"]').isVisible()&&await verification.isVisible(),'missing ETag permits deletion with warning and typed confirmation');
            check(!(await page.locator('[data-testid="cloud-delete-confirm"]').isEnabled()),'deletion requires exact confirmation');await verification.fill('确定删除');check(await page.locator('[data-testid="cloud-delete-confirm"]').isEnabled(),'exact confirmation enables deletion without ETag');
            await shot('webdav-compatibility-delete-desktop');await cancelDelete();check(state.content===cloud,'cancel deletion keeps cloud file');
            await openDelete();state.content=cloud+' ';await confirmDelete();await card.getByText('云端备份已变化',{exact:false}).waitFor();check(state.content===cloud+' '&&state.calls.filter(call=>call.method==='DELETE').length===0,'remote change after deletion preview stops deletion');state.content=cloud;
            state.failDelete=true;await openDelete();await confirmDelete();await card.getByText('云端备份已变化',{exact:false}).waitFor();check(state.content===cloud&&state.calls.filter(call=>call.method==='DELETE').length===1,'conditional deletion failure is not retried unconditionally');state.failDelete=false;
            for(const lang of ['zh-CN','en-US']) {
                await savePatch({uiLanguage:lang,theme:lang==='zh-CN'?'dark':'light'});await page.reload({waitUntil:'domcontentloaded'});await navigate();await page.setViewportSize({width:390,height:900});
                const warning=JSON.parse(fs.readFileSync(path.join(__dirname,'../../src/core/i18n/messages/cloud-backup',lang+'.json'),'utf8')).messages['settings.webdav.concurrentWarning'];
                await previewSync();await chooseIntent('upload');check((await dialog.locator('[data-testid="webdav-sync-compatibility"]').innerText()).trim()===warning,'sync warning is localized: '+lang);
                check(await dialog.evaluate(el=>{const r=el.getBoundingClientRect();return el.scrollWidth<=el.clientWidth&&r.top>=0&&r.bottom<=innerHeight;}),'sync dialog fits mobile viewport: '+lang);await shot('webdav-compatibility-sync-mobile-'+lang);await cancelSync();
                await openDelete();check((await deletion.locator('[data-testid="webdav-delete-compatibility"]').innerText()).trim()===warning,'deletion warning is localized: '+lang);
                await shot('webdav-compatibility-delete-mobile-'+lang);
                report.mobileDeletion=await deletion.evaluate(el=>{const r=el.getBoundingClientRect();return {width:el.scrollWidth,clientWidth:el.clientWidth,top:r.top,bottom:r.bottom,viewport:innerHeight};});
                check(await deletion.evaluate(el=>{const r=el.getBoundingClientRect();return el.scrollWidth<=el.clientWidth&&r.top>=0&&r.bottom<=innerHeight;}),'deletion dialog fits mobile viewport: '+lang);await cancelDelete();
            }
            await savePatch({uiLanguage:'zh-CN',theme:'light'});await page.reload({waitUntil:'domcontentloaded'});await navigate();await openDelete();await confirmDelete();check(state.content===null&&state.folder,'confirmed deletion removes only backup and keeps directory');
            const after=await readLocal();check(after.config.to==='it'&&JSON.stringify(after.credentials)===JSON.stringify(initialLocal.credentials),'deletion preserves device settings and credentials');
            check(state.calls.filter(call=>call.method==='DELETE').every(call=>call.url==='/dav/FluentRead/fluentread-config.encrypted.json'&&call.match==='*'),'compatibility deletion targets only backup file');
            await previewSync();await confirmSync();check(state.content&&state.version===4,'manual sync recreates backup after deletion');check(report.consoleErrors.length===0,'no unhandled options errors');report.ok=true;return;
        }
        if (process.argv.includes('--delete-only')) {
            const deletion=page.locator('.cloud-delete-dialog');
            const verification=deletion.locator('[data-testid="cloud-delete-verification"] input');
            const deleteButton=page.locator('[data-testid="cloud-delete-confirm"]');
            const deletionCount=()=>state.calls.filter(call=>call.method==='DELETE').length;
            async function openDelete() {await page.locator('[data-testid="webdav-delete-backup"]').click();await deletion.waitFor();}
            async function cancelDelete() {await page.locator('[data-testid="cloud-delete-cancel"]').click();await deletion.waitFor({state:'hidden'});}
            async function confirmDelete() {if (await verification.count()) await verification.fill('确定删除');await deleteButton.click();await deletion.waitFor({state:'hidden'});}
            async function readLocal() {return page.evaluate(async()=>({config:(await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:config'})).value,credentials:(await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:credentials'})).value}));}
            await openDelete();check((await deletion.innerText()).includes('没有云端备份'),'empty backup has an explicit harmless finish state');
            await confirmDelete();check(writes()===0&&deletionCount()===0,'finishing an empty target makes no cloud writes');
            await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();await page.locator('[data-testid="webdav-confirm"]').click();await dialog.waitFor({state:'hidden'});
            const cloud=state.content;
            await openDelete();
            check((await deletion.innerText()).includes('fixture-user')&&(await page.locator('[data-testid="webdav-delete-server"]').innerText())===url,'delete confirmation identifies the actual account and server');
            check(await verification.inputValue()===''&&!(await deleteButton.isEnabled())&&(await deleteButton.innerText())==='删除备份','deletion requires typed confirmation and uses the concise button label');
            await verification.fill('确认删除');check(!(await deleteButton.isEnabled()),'a different confirmation phrase cannot enable deletion');
            await verification.fill('确定删除');check(await deleteButton.isEnabled()&&deletionCount()===0,'matching the exact phrase enables confirmation without deleting');
            await verification.press('Enter');check(await deletion.isVisible()&&state.content===cloud&&deletionCount()===0,'Enter in the confirmation field cannot delete a backup');
            await page.evaluate(async()=>{await new Promise(requestAnimationFrame);await Promise.all(document.getAnimations().filter(animation=>animation.effect?.getComputedTiming().iterations!==Infinity).map(animation=>animation.finished.catch(()=>undefined)));});
            check(await deleteButton.evaluate(el=>getComputedStyle(el).backgroundColor)===await page.locator('[data-testid="webdav-sync-now"]').evaluate(el=>getComputedStyle(el).backgroundColor),'deletion confirmation follows the existing primary button theme');
            await verification.fill('');check(!(await deleteButton.isEnabled()),'clearing the phrase disables confirmation again');
            check((await deletion.innerText()).includes('确认后将从 WebDAV 删除当前云端备份')&&(await deletion.innerText()).includes('仅删除云端备份，本机配置与密钥仍保留在当前设备。')&&await page.locator('.cloud-delete-note:visible').count()===0,'deletion foregrounds provider removal and local preservation');
            check(await verification.getAttribute('placeholder')==='输入「确定删除」'&&await verification.getAttribute('aria-label')==='输入「确定删除」','confirmation field retains its accessible hint');
            check((await deletion.locator('.cloud-delete-instruction').innerText())==='请输入「确定删除」以确认删除。'&&await deletion.locator('[data-testid="cloud-delete-phrase"]').innerText()==='确定删除'&&await deletion.locator('[data-testid="cloud-delete-phrase"]').evaluate(el=>Number(getComputedStyle(el).fontWeight)>=600),'required confirmation text is visible and bold above the field');
            check(await deletion.locator('[data-testid="cloud-delete-impact"] .cloud-delete-instruction').count()===1&&await deletion.locator('[data-testid="cloud-delete-verification"] .cloud-delete-instruction').count()===0,'deletion impact and confirmation instruction share a single notice');
            const detailsToggle=deletion.locator('[data-testid="cloud-delete-details-toggle"]');
            check(await detailsToggle.getAttribute('aria-expanded')==='false','secondary deletion details start collapsed');
            const beforeDetails=await deletion.boundingBox();const beforeButton=await deleteButton.boundingBox();
            await detailsToggle.press('Enter');await page.locator('.cloud-delete-details').waitFor();check((await page.locator('.cloud-delete-details').innerText()).includes('历史版本')&&await detailsToggle.getAttribute('aria-expanded')==='true','keyboard opens retained-copy details');
            check(JSON.stringify(await deletion.boundingBox())===JSON.stringify(beforeDetails)&&JSON.stringify(await deleteButton.boundingBox())===JSON.stringify(beforeButton),'opening details keeps dialog and delete button in exactly the same position');await shot('cloud-delete-webdav-details-desktop');await detailsToggle.press('Space');await page.locator('.cloud-delete-details').waitFor({state:'hidden'});
            check(await page.locator('.cloud-delete-note:visible').count()===0,'keyboard closes retained-copy details');
            check(await page.locator('[data-testid="cloud-method-google-drive"]').isDisabled(),'provider switching is locked during deletion confirmation');
            check(deletionCount()===0&&state.content===cloud,'opening deletion confirmation does not delete a file');
            await shot('cloud-delete-webdav-desktop');await verification.fill('确定删除');await cancelDelete();
            check(state.content===cloud&&deletionCount()===0,'cancel preserves the cloud backup');
            await openDelete();check(await verification.inputValue()===''&&!(await deleteButton.isEnabled()),'reopening deletion clears its typed confirmation');await deletion.press('Escape');await deletion.waitFor({state:'hidden'});check(state.content===cloud,'Escape cancels deletion');
            await openDelete();await page.reload({waitUntil:'domcontentloaded'});await navigate();await openDelete();await cancelDelete();
            check(deletionCount()===0&&state.content===cloud,'reopening settings releases a pending deletion without deleting');
            state.etagMode='none';await openDelete();check(await page.locator('[data-testid="webdav-delete-compatibility"]').isVisible()&&await verification.isVisible(),'missing ETag allows deletion after content verification and typed confirmation');await cancelDelete();state.etagMode='prop';
            await openDelete();state.version++;await confirmDelete();await card.getByText('云端备份已变化',{exact:false}).waitFor();
            check(deletionCount()===0&&state.content===cloud,'changed remote version requires a fresh confirmation');
            state.failDelete=true;await openDelete();await confirmDelete();await card.getByText('云端备份已变化',{exact:false}).waitFor();
            check(state.content===cloud,'conditional DELETE rejection leaves backup intact');state.failDelete=false;
            for (const [lang,theme,width] of [['en-US','light',390],['ja-JP','light',390],['ko-KR','light',390],['fr-FR','light',390],['es-ES','light',390],['ru-RU','light',390],['zh-CN','dark',1440]]) {
                await savePatch({uiLanguage:lang,theme});await page.reload({waitUntil:'domcontentloaded'});await navigate();await page.setViewportSize({width,height:1000});await openDelete();
                const text=await deletion.innerText();const copy=require(`../../src/core/i18n/messages/cloud-backup/${lang}.json`).messages;
                check(!text.includes('settings.cloud.')&&text.includes(copy['settings.cloud.deleteTitle'])&&text.includes(copy['settings.cloud.deleteDescription']),`${lang} deletion copy resolves in the selected language`);
                check(await deletion.locator('.cloud-delete-instruction').innerText()===copy['settings.cloud.deleteVerificationPrompt'].replace('{phrase}',copy['settings.cloud.deletePhrase']),`${lang} confirmation instruction is one complete localized sentence`);
                const hint=copy['settings.cloud.deleteVerification'].replace('{phrase}',copy['settings.cloud.deletePhrase']);
                check(await verification.getAttribute('placeholder')===hint&&await verification.getAttribute('aria-label')===hint&&!(await deleteButton.isEnabled()),`${lang} deletion requests the localized confirmation phrase accessibly`);
                await verification.fill(copy['settings.cloud.deletePhrase']);check(await deleteButton.isEnabled(),`${lang} matching confirmation enables deletion`);
                check(await deletion.evaluate(el=>el.scrollWidth<=el.clientWidth+1&&document.documentElement.scrollWidth<=innerWidth+1),`${lang} deletion dialog has no horizontal overflow`);
                await page.evaluate(async()=>{await Promise.all(document.getAnimations().filter(animation=>animation.effect?.getComputedTiming().iterations!==Infinity).map(animation=>animation.finished.catch(()=>undefined)));});
                const closedBounds=await deletion.boundingBox();await deletion.locator('[data-testid="cloud-delete-details-toggle"]').click();await page.locator('.cloud-delete-details').waitFor();check(JSON.stringify(await deletion.boundingBox())===JSON.stringify(closedBounds),`${lang} opening details does not move or resize the dialog`);
                check(await page.locator('.fluentread-cloud-delete-help:visible').evaluate(el=>{const r=el.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1&&r.top>=0&&r.bottom<=innerHeight+1;}),`${lang} details stay inside the viewport`);
                const contrasts=await page.evaluate(()=>{
                    const luminance=color=>{const [r,g,b]=color.match(/[\d.]+/g).slice(0,3).map(Number).map(value=>{const c=value/255;return c<=.04045?c/12.92:((c+.055)/1.055)**2.4;});return .2126*r+.7152*g+.0722*b;};
                    const ratio=(a,b)=>(Math.max(a,b)+.05)/(Math.min(a,b)+.05);
                    const button=document.querySelector('[data-testid="cloud-delete-confirm"]');const style=getComputedStyle(button);
                    const primary=getComputedStyle(document.querySelector('[data-testid="webdav-sync-now"]'));
                    return [ratio(luminance(getComputedStyle(document.querySelector('.cloud-delete-note')).color),luminance(getComputedStyle(document.querySelector('.fluentread-cloud-delete-help')).backgroundColor)),ratio(luminance(style.color),luminance(style.backgroundColor)),ratio(luminance(primary.color),luminance(primary.backgroundColor))];
                });check(contrasts[0]>=4.5&&contrasts[1]>=contrasts[2]-.01,`${lang} deletion notes are readable and confirmation matches native primary contrast`);await deletion.locator('[data-testid="cloud-delete-details-toggle"]').click();
                if (lang==='en-US') await shot('cloud-delete-webdav-english-mobile');
                if (lang==='zh-CN') await shot('cloud-delete-webdav-dark-desktop');
                await cancelDelete();
            }
            await savePatch({uiLanguage:'zh-CN',theme:'light'});await page.reload({waitUntil:'domcontentloaded'});await navigate();await page.setViewportSize({width:390,height:900});
            state.content='broken or future format backup';state.version++;
            await openDelete();await verification.fill('确定删除');check(await deleteButton.isEnabled(),'unreadable backup can be deleted without decrypting after typed confirmation');await shot('cloud-delete-webdav-mobile');
            const before=await readLocal();const version=state.version;await confirmDelete();
            const after=await readLocal();check(state.content===null&&state.folder,'confirmed deletion removes only the file and keeps its directory');
            check(state.calls.some(call=>call.method==='DELETE'&&call.match===`"v${version}"`),'deletion sends the confirmed strong ETag');
            check(state.calls.filter(call=>call.method==='DELETE').every(call=>call.url==='/dav/FluentRead/fluentread-config.encrypted.json'),'no directory or unrelated file is deleted');
            check(JSON.stringify(before)===JSON.stringify(after),'actual local configuration and credentials remain unchanged after deletion');
            check(!(await card.innerText()).includes('上次同步')&&await page.locator('[data-testid="webdav-setup"]').isVisible(),'deletion clears local sync time and keeps connection settings');
            const count=deletionCount();await openDelete();await confirmDelete();check(deletionCount()===count,'repeating deletion of an absent file is harmless');
            await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();check((await dialog.innerText()).includes('将这台设备的配置保存到云端'),'sync after deletion offers a new first backup');await page.locator('[data-testid="webdav-confirm"]').click();await dialog.waitFor({state:'hidden'});
            check(Boolean(state.content),'manual sync can create a new backup after deletion');
            check(report.consoleErrors.length===0,'deletion UI has no console errors');report.ok=true;return;
        }
        if (process.argv.includes('--sensitive-only')) {
            const toggle=page.locator('[data-testid="cloud-include-sensitive"]');
            const switchInput=toggle.locator('input[role="switch"]');
            const basicInput=page.locator('[data-testid="cloud-include-settings"] input[role="switch"]');
            const scope=page.locator('[data-testid="cloud-sync-scope"]');
            const consent=page.locator('.cloud-consent-dialog');
            async function expectBasic() {check(await basicInput.isChecked()&&!await basicInput.isEnabled(),'basic settings are always selected and cannot be disabled');}
            async function expectOff(label) {check(await switchInput.getAttribute('aria-checked')==='false',label);await expectBasic();}
            async function expectOn(label) {check(await switchInput.getAttribute('aria-checked')==='true',label);await expectBasic();}
            async function shotScope(name) {
                check(await scope.evaluate(el=>el.scrollWidth<=el.clientWidth),'scope rows wrap without horizontal overflow: '+name);
                const target=path.join(artifactsDir,name+'.png');await scope.screenshot({path:target,animations:'disabled'});report.screenshots.push(target);
            }
            async function allowSensitive() {
                await toggle.click();await consent.waitFor();
                check(!(await page.locator('[data-testid="cloud-consent-confirm"]').isEnabled()),'sensitive confirmation requires an unchecked acknowledgement');
                await page.locator('[data-testid="cloud-risk-acknowledgement"]').check();
                await page.locator('[data-testid="cloud-consent-confirm"]').click();await consent.waitFor({state:'hidden'});
                check(await switchInput.getAttribute('aria-checked')==='true','explicit acknowledgement enables subsequent operations');
                await expectBasic();
            }
            async function readPayload() {
                return page.evaluate(async content=>{
                    const envelope=JSON.parse(content);const decode=value=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));
                    const material=await crypto.subtle.importKey('raw',new TextEncoder().encode('FluentReadEncryption'),'PBKDF2',false,['deriveKey']);
                    const key=await crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',iterations:envelope.iterations,salt:decode(envelope.salt)},material,{name:'AES-GCM',length:256},false,['decrypt']);
                    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:decode(envelope.iv),additionalData:new TextEncoder().encode('fluentread-drive-encrypted:1:PBKDF2:SHA-256:600000:AES-256-GCM'),tagLength:128},key,decode(envelope.ciphertext));
                    return JSON.parse(new TextDecoder().decode(plain));
                },state.content);
            }
            async function credentials() {return page.evaluate(async()=> (await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:credentials'})).value);}
            async function confirm() {const enabled=await switchInput.isChecked();await page.locator('[data-testid="webdav-confirm"]').click();await dialog.waitFor({state:'hidden'});check(await switchInput.isChecked()===enabled,'completing an operation preserves the selected scope');}
            const beforeConsent=state.calls.length;
            await expectOff('sensitive information is excluded by default');await shot('cloud-default-scope-desktop');
            check(await scope.locator('.cloud-scope-option').count()===2,'basic and sensitive settings are two peer rows');
            await scope.locator('label[for="webdav-include-settings"]').click({force:true});await expectBasic();
            await shotScope('cloud-scope-basic-desktop');
            await toggle.click();await consent.waitFor();
            check((await consent.innerText()).includes('加密口令公开')&&(await consent.innerText()).includes('第三方账号被盗'),'risk dialog explains public encryption and stolen third-party accounts');
            check(await page.locator('[data-testid="cloud-consent-cancel"]').innerText()==='取消'&&await page.locator('[data-testid="cloud-consent-confirm"]').innerText()==='同意并开启'&&!(await consent.innerText()).includes('本次'),'consent actions and acknowledgement describe a persistent choice');
            await shot('cloud-sensitive-consent-desktop');
            await page.locator('[data-testid="cloud-consent-cancel"]').click();await consent.waitFor({state:'hidden'});
            await expectOff('cancelling risk acknowledgement leaves sensitive sync disabled');
            check(state.calls.length===beforeConsent,'opening and cancelling risk dialog makes no provider requests');
            await savePatch({proxy:{openai:'https://fixture.invalid/?key=fixture-private-url'},system_role:'fixture-private-prompt'});
            await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();
            check((await dialog.locator('[data-testid="cloud-preview-scope"]').innerText()).includes('仅基础配置'),'preview repeats the selected settings-only scope');
            await confirm();
            const ordinary=await readPayload();const ordinaryText=JSON.stringify(ordinary);
            check(!ordinaryText.includes('fixture-private')&&!ordinaryText.includes('fixture-app-password'),'default decrypted backup excludes keys, bodies, authenticated URLs, private prompts and connection password');
            check(!Object.hasOwn(ordinary.config,'token')&&!Object.hasOwn(ordinary.config,'proxy'),'settings-only payload omits sensitive fields instead of empty deletion placeholders');
            await savePatch({to:'de',token:{openai:'fixture-device-key'},apiKeys:{openai:['fixture-device-key']},proxy:{openai:'https://device.fixture.invalid/v1'},customBody:{openai:'{"auth":"fixture-device-body"}'}});
            await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();await chooseIntent('download');await confirm();
            const device=await credentials();
            check(JSON.stringify(device).includes('fixture-device-key'),'restoring a settings-only backup preserves device credentials');
            check((await page.evaluate(()=>chrome.runtime.sendMessage({type:'configStorageRead',key:'local:config'}))).value.proxy.openai==='https://device.fixture.invalid/v1','settings-only restore preserves the endpoint bound to local credentials');
            await allowSensitive();await shotScope('cloud-scope-sensitive-desktop');await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();await chooseIntent('upload');await confirm();
            const complete=await readPayload();
            check(complete.version===1&&JSON.stringify(complete).includes('fixture-device-key')&&JSON.stringify(complete).includes('fixture-device-body'),'explicit consent creates a legacy-compatible complete backup');
            await expectOn('sensitive upload keeps the option enabled');
            await toggle.click();await expectOff('manual disabling restores the ordinary scope');
            await savePatch({to:'ja',token:{openai:'fixture-new-device-key'},apiKeys:{openai:['fixture-new-device-key']},proxy:{openai:'https://new-device.fixture.invalid/v1'}});
            const legacyContent=state.content;const legacyVersion=state.version;
            await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();
            check(await dialog.locator('[data-testid="cloud-legacy-sensitive"]').isVisible(),'old complete backup has a visible sensitive-content warning');
            await chooseIntent('download');await shot('cloud-legacy-restore-desktop');await confirm();
            check(JSON.stringify(await credentials()).includes('fixture-new-device-key'),'default restore from a legacy complete backup preserves local keys');
            check((await page.evaluate(()=>chrome.runtime.sendMessage({type:'configStorageRead',key:'local:config'}))).value.proxy.openai==='https://new-device.fixture.invalid/v1','legacy restore cannot bind local keys to the old cloud endpoint');
            check(state.version===legacyVersion&&state.content===legacyContent,'default restore leaves the existing sensitive cloud file untouched');
            await allowSensitive();await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();await chooseIntent('download');await confirm();
            check(JSON.stringify(await credentials()).includes('fixture-device-key'),'explicit sensitive restore still imports complete legacy credentials');
            await toggle.click();await expectOff('manual disabling after restore keeps subsequent backups ordinary');
            // 普通设置完全一致时，仍要允许用户主动替换含敏感信息的旧云文件。
            await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();
            check(await page.locator('[data-testid="webdav-direction-upload"]').isVisible(),'scope change remains actionable even when ordinary settings are identical');
            await chooseIntent('upload');await confirm();
            check(!JSON.stringify(await readPayload()).includes('fixture-device-key'),'saving settings-only removes secrets from the current cloud file');
            check(JSON.stringify(await credentials()).includes('fixture-device-key'),'downgrading cloud scope does not erase local credentials');
            await allowSensitive();await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();
            await dialog.getByRole('button',{name:'取消',exact:true}).click();await dialog.waitFor({state:'hidden'});await expectOn('cancelling preview keeps the sensitive preference');
            await page.locator('[data-testid="cloud-method-google-drive"]').check();
            await expectOn('switching provider preserves the shared local preference');
            await page.locator('[data-testid="cloud-method-webdav"]').check();await expectOn('returning to provider keeps the selected scope');
            state.failRead=true;await page.locator('[data-testid="webdav-sync-now"]').click();await card.locator('.drive-error').waitFor();await expectOn('preview preparation failure preserves sensitive preference');state.failRead=false;
            await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();await chooseIntent('upload');state.failPut=true;await confirm();state.failPut=false;await expectOn('commit failure preserves sensitive preference');
            await page.reload({waitUntil:'domcontentloaded'});await navigate();await expectOn('reopening settings restores the sensitive preference');
            await shot('cloud-sensitive-persisted-desktop');
            const other=await newPageWithoutForeground(context,30000);await other.goto(settingsUrl,{waitUntil:'domcontentloaded'});await other.locator('button[data-section="settings-data"]').click();
            const otherInput=other.locator('[data-testid="cloud-include-sensitive"] input[role="switch"]');await otherInput.waitFor({state:'attached'});check(await otherInput.isChecked(),'another settings page reads the persisted preference');
            await toggle.click();await other.waitForFunction(()=>document.querySelector('[data-testid="cloud-include-sensitive"] input').getAttribute('aria-checked')==='false');check(!await otherInput.isChecked(),'turning off updates another open settings page');await other.close();
            await page.evaluate(()=>{globalThis.__originalSensitiveSetItem=Storage.prototype.setItem;Storage.prototype.setItem=function(key,value){if(key==='fluentread-cloud-backup-include-sensitive')throw new Error('fixture storage failure');return globalThis.__originalSensitiveSetItem.call(this,key,value);};});
            await toggle.click();await consent.waitFor();await page.locator('[data-testid="cloud-risk-acknowledgement"]').check();await page.locator('[data-testid="cloud-consent-confirm"]').click();await consent.waitFor({state:'hidden'});await expectOff('failed preference save does not enable sensitive backup');check((await card.innerText()).includes('无法保存敏感配置选择'),'preference write failure is visible');
            await page.evaluate(()=>{Storage.prototype.setItem=globalThis.__originalSensitiveSetItem;delete globalThis.__originalSensitiveSetItem;});
            const quick=await newPageWithoutForeground(context,30000);await quick.goto(settingsUrl,{waitUntil:'domcontentloaded'});await quick.locator('button[data-section="settings-data"]').click();
            await quick.locator('[data-testid="cloud-include-sensitive"]').click();await quick.locator('[data-testid="cloud-risk-acknowledgement"]').check();await quick.locator('[data-testid="cloud-consent-confirm"]').click();await quick.close();
            await page.reload({waitUntil:'domcontentloaded'});await navigate();await expectOn('immediate close after acknowledgement preserves enabled preference');
            await toggle.click();await page.reload({waitUntil:'domcontentloaded'});await navigate();await expectOff('manual disabling remains off after reopening');
            await page.setViewportSize({width:390,height:900});await activateExtensionTabWithoutForeground(context,page);await shot('cloud-default-scope-mobile');
            await shotScope('cloud-scope-basic-mobile');
            await toggle.click();await consent.waitFor();
            check(await consent.evaluate(el=>el.scrollWidth<=el.clientWidth),'risk dialog wraps without horizontal overflow at 390px');await shot('cloud-sensitive-consent-mobile');
            await page.keyboard.press('Escape');await consent.waitFor({state:'hidden'});await expectOff('Escape cancels risk acknowledgement');
            for (const language of ['en-US','ja-JP','ko-KR','fr-FR','ru-RU','es-ES']) {
                await savePatch({uiLanguage:language,uiLanguageSetupCompleted:true});await page.reload({waitUntil:'domcontentloaded'});await navigate();
                await expectBasic();
                check(!(await scope.innerText()).includes('settings.cloud.'),'scope strings resolve in '+language);
                await shotScope('cloud-scope-'+language+'-mobile');
                await toggle.click();await consent.waitFor();
                const text=await consent.innerText();
                check(!text.includes('settings.cloud.')&&!/[\u3400-\u9fff]/u.test(language==='en-US'?text:''),'consent strings resolve in '+language);
                check(await consent.evaluate(el=>el.scrollWidth<=el.clientWidth),'localized consent wraps at 390px: '+language);
                if(language==='en-US')await shot('cloud-sensitive-consent-english-mobile');
                await page.locator('[data-testid="cloud-consent-cancel"]').click();await consent.waitFor({state:'hidden'});
            }
            await savePatch({uiLanguage:'zh-CN',theme:'dark'});await page.reload({waitUntil:'domcontentloaded'});await navigate();await page.setViewportSize({width:1440,height:1000});
            await shotScope('cloud-scope-dark-desktop');
            await toggle.click();await consent.waitFor();await shot('cloud-sensitive-consent-dark-desktop');
            const riskContrast=await consent.locator('.cloud-consent-risk').evaluate(el=>{
                const luminance=color=>{const [r,g,b]=color.match(/[\d.]+/g).slice(0,3).map(Number).map(value=>{const c=value/255;return c<=.04045?c/12.92:((c+.055)/1.055)**2.4;});return .2126*r+.7152*g+.0722*b;};
                const background=luminance(getComputedStyle(el).backgroundColor);const text=luminance(getComputedStyle(el.querySelector('p')).color);
                return (Math.max(background,text)+.05)/(Math.min(background,text)+.05);
            });
            check(riskContrast>=4.5,'dark risk message has readable text contrast');
            check(report.consoleErrors.length===0,'sensitive scope UI has no unhandled console errors');report.ok=true;return;
        }
        await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();
        check(!state.folder && writes()===0 && state.calls.some(c => c.method==='PROPFIND' && c.url==='/dav/FluentRead/'),'missing-parent 409 reaches first-backup preview without creating a folder or file');
        await shot('webdav-first-backup-409-preview');
        check((await dialog.innerText()).includes('fixture-user'),'preview identifies the configured account');
        check(!(await dialog.innerText()).includes('fixture-private'),'preview does not expose complete credentials');
        check(await dialog.locator('input[type="password"]').count()===0,'backup has no user encryption passphrase');
        await dialog.getByRole('button',{name:'取消',exact:true}).click();await dialog.waitFor({state:'hidden'});check(writes()===0,'cancelling first preview leaves cloud unchanged');
        await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();
        await page.reload({waitUntil:'domcontentloaded'});await navigate();
        await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor({timeout:6000});
        check(writes()===0,'reloading an unconfirmed preview releases its owner and permits a fresh preview');
        await dialog.getByRole('button',{name:'取消',exact:true}).click();await dialog.waitFor({state:'hidden'});
        const otherPage=await newPageWithoutForeground(context,30000);
        await otherPage.goto(settingsUrl,{waitUntil:'domcontentloaded'});
        await otherPage.locator('[data-testid="webdav-sync-now"]').waitFor();
        await otherPage.locator('[data-testid="webdav-sync-now"]').click();await otherPage.locator('.drive-dialog').waitFor();
        await page.locator('[data-testid="webdav-sync-now"]').click();await card.getByText('另一个设置页面正在确认同步',{exact:false}).waitFor();
        check(writes()===0,'a second settings page cannot replace another page’s unconfirmed preview');
        await otherPage.close();
        await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor({timeout:6000});
        check(writes()===0,'closing the owning settings tab releases its preview without cloud writes');
        await dialog.getByRole('button',{name:'取消',exact:true}).click();await dialog.waitFor({state:'hidden'});
        const changer=await newPageWithoutForeground(context,30000);
        await changer.goto(settingsUrl,{waitUntil:'domcontentloaded'});
        const changedConnection=await changer.evaluate(async url=>{
            const saved=await chrome.runtime.sendMessage({type:'webDavConfigBackup',action:'settings',clientId:'fixture-change-account'});
            return chrome.runtime.sendMessage({type:'webDavConfigBackup',action:'save',clientId:'fixture-change-account',connection:{url,username:'fixture-other',password:'fixture-app-password',allowInsecure:true,revision:saved.data.revision}});
        },url);
        check(changedConnection.success===true,'another trusted settings page can change the connection after preview cancellation');
        await changer.close();
        await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();
        check((await dialog.innerText()).includes('fixture-other'),'new preview identifies the account changed in another page');
        check((await card.locator('[data-testid="webdav-account"]').innerText()).includes('fixture-other'),'the account beside sync refreshes to the connection used by the preview');
        await dialog.getByRole('button',{name:'取消',exact:true}).click();await dialog.waitFor({state:'hidden'});
        const restoredConnection=await page.evaluate(async url=>{
            const saved=await chrome.runtime.sendMessage({type:'webDavConfigBackup',action:'settings',clientId:'fixture-restore-account'});
            return chrome.runtime.sendMessage({type:'webDavConfigBackup',action:'save',clientId:'fixture-restore-account',connection:{url,username:'fixture-user',password:'fixture-app-password',allowInsecure:true,revision:saved.data.revision}});
        },url);
        check(restoredConnection.success===true && writes()===0,'changing accounts and cancelling their previews never writes a cloud backup');
        await page.reload({waitUntil:'domcontentloaded'});await navigate();
        await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();await page.locator('[data-testid="webdav-confirm"]').click();await dialog.waitFor({state:'hidden'});
        check(state.version===1 && state.content && !state.content.includes('fixture-private') && !state.content.includes('fixture-app-password'),'confirmed first backup uploads only a ciphertext envelope');
        await page.locator('[data-testid="webdav-account"]').waitFor();
        check(await card.locator('.webdav-connection').count()===0,'configured account is not duplicated above the action');
        check((await card.innerText()).split('fixture-user').length===2,'configured username appears once');
        const actionRect=await page.locator('[data-testid="webdav-sync-now"]').boundingBox();const accountRect=await page.locator('[data-testid="webdav-account"]').boundingBox();
        check(accountRect.x>actionRect.x+actionRect.width,'desktop account summary is to the right of the sync action');
        check(state.calls.some(call=>call.method==='GET'&&call.match==='"v1"'),'missing GET ETag is recovered and checked through file properties');
        await page.locator('[data-testid="cloud-backup-privacy"]').hover();await page.getByText('仅访问你指定服务器下的 FluentRead 备份文件',{exact:true}).waitFor();await shot('webdav-privacy-desktop');await page.locator('[data-testid="webdav-sync-now"]').hover();await shot('webdav-backup-desktop');
        const requestCount=state.calls.length;
        await page.reload({waitUntil:'domcontentloaded'});await navigate();await page.locator('[data-testid="webdav-sync-now"]').waitFor();
        check(state.calls.length===requestCount,'reopening remembers selected method and connection without network requests');
        await savePatch({to:'de',token:{},apiKeys:{},customBody:{}});
        await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();
        await chooseIntent('download');
        check((await dialog.innerText()).includes('WebDAV'),'restore review describes the correct provider');
        check(await dialog.locator('.drive-change').count()>0,'restore review shows changed settings by default');
        check(!(await dialog.innerText()).includes('API Key、OAuth Token 与鉴权信息') && !(await dialog.innerText()).includes('fixture-private'),'settings-only preview omits connection differences and secrets');
        await shot('webdav-restore-review');
        await page.locator('[data-testid="webdav-confirm"]').click();await dialog.waitFor({state:'hidden'});
        const restored=await page.evaluate(async () => ({config:await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:config'}),credentials:await chrome.runtime.sendMessage({type:'configStorageRead',key:'local:credentials'})}));
        check(restored.config.value.to==='fr' && !JSON.stringify(restored.credentials.value).includes('fixture-private-key'),'settings-only restore does not import excluded credentials');
        check(state.version===1,'restoring does not rewrite the server file');
        await savePatch({to:'de'});await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();
        await chooseIntent('upload');
        const original=state.content;state.failPut=true;
        await page.locator('[data-testid="webdav-confirm"]').click();await dialog.waitFor({state:'hidden'});
        await card.getByText('云端备份已变化',{exact:false}).waitFor();check(state.content===original && state.version===1,'ETag rejection keeps existing cloud backup intact');state.failPut=false;
        await savePatch({hotkey:'Shift'});
        await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();await chooseIntent('merge');
        check((await dialog.innerText()).includes('逐项合并'),'merge remains a secondary deliberate action');
        check((await dialog.innerText()).includes('鼠标悬浮快捷键') && (await dialog.innerText()).includes('目标语言'),'merge review shows recognizable single-side modifications by default');
        await shot('webdav-merge-changes');
        await page.locator('[data-testid="webdav-confirm"]').click();await dialog.waitFor({state:'hidden'});
        check(state.version===2 && state.content!==original && state.calls.some(call=>call.method==='PUT'&&call.match==='"v1"'),'second modified backup succeeds without a GET ETag and uses conditional PUT');
        const updated=state.content;
        await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();
        check((await dialog.innerText()).includes('配置已一致'),'repeated sync recognizes identical settings');
        await page.locator('[data-testid="webdav-confirm"]').click();await dialog.waitFor({state:'hidden'});
        check(state.version===2 && state.content===updated,'identical configuration does not rewrite the backup');
        state.etagMode='head';
        await savePatch({to:'es'});await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();await chooseIntent('merge');
        await page.locator('[data-testid="webdav-confirm"]').click();await dialog.waitFor({state:'hidden'});
        check(state.version===3 && state.calls.some(call=>call.method==='HEAD') && state.calls.some(call=>call.method==='PUT'&&call.match==='"v2"'),'HEAD-only ETag permits a second safe modified backup');
        const headBackup=state.content;const readOnlyWrites=writes();
        state.etagMode='none';await savePatch({to:'de'});
        await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();
        check(await dialog.locator('[data-testid="webdav-sync-compatibility"]').isVisible(),'missing version permits all sync choices with a concurrency notice');await chooseIntent('download');
        check(await dialog.evaluate(el=>el.querySelector('.drive-review-title').getBoundingClientRect().top-el.querySelector('.drive-preview-notice').getBoundingClientRect().bottom>=20),'restore notice has a clear gap before review content');
        check(await page.locator('[data-testid="webdav-confirm"]').isEnabled(),'restore remains available without any server ETag');
        check(await page.locator('[data-testid="webdav-back"]').count()===1,'compatibility preview allows returning to upload and merge choices');
        await shot('webdav-restore-only-desktop');
        await dialog.locator('.drive-footer-actions .el-button').first().click();await dialog.waitFor({state:'hidden'});
        check(writes()===readOnlyWrites && state.content===headBackup,'cancelling a read-only preview never changes the cloud backup');
        await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();await chooseIntent('download');await page.locator('[data-testid="webdav-confirm"]').click();await dialog.waitFor({state:'hidden'});
        const readOnlyRestored=await page.evaluate(()=>chrome.runtime.sendMessage({type:'configStorageRead',key:'local:config'}));
        check(readOnlyRestored.value.to==='es' && writes()===readOnlyWrites,'confirming restore without ETag restores settings and never writes');
        state.etagMode='prop';await savePatch({to:'de'});
        await page.setViewportSize({width:390,height:900});await activateExtensionTabWithoutForeground(context,page);
        check(await page.evaluate(() => document.documentElement.scrollWidth<=document.documentElement.clientWidth),'390px backup has no horizontal overflow');await shot('webdav-backup-mobile');
        await page.locator('[data-testid="webdav-setup"]').click();await setup.waitFor();await shot('webdav-connection-mobile');
        check(await setup.evaluate(el => {const rect=el.getBoundingClientRect();return el.scrollWidth<=el.clientWidth && rect.top>=0 && rect.bottom<=window.innerHeight;}),'390px connection dialog fits the viewport');
        await setup.getByRole('button',{name:'取消',exact:true}).click();await setup.waitFor({state:'hidden'});
        for (const language of ['en-US','ja-JP','ko-KR','fr-FR','ru-RU','es-ES']) {
            await savePatch({uiLanguage:language,uiLanguageSetupCompleted:true});await page.reload({waitUntil:'domcontentloaded'});await navigate();await page.locator('[data-testid="webdav-sync-now"]').waitFor();
            check(!(await card.innerText()).includes('配置云备份') && !(await card.innerText()).includes('请先设置'),'cloud backup is localized: '+language);
            check(await page.evaluate(() => document.documentElement.scrollWidth<=document.documentElement.clientWidth),'localized narrow layout: '+language);
            await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();await chooseIntent('merge');
            check(!(await dialog.innerText()).includes('settings.cloud.'),'preview resolves message keys: '+language);
            check(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth),'localized review fits narrow screen: '+language);
            if (language==='en-US') {const text=await card.innerText();check(!/[\u3400-\u9fff]/u.test(text),'English cloud card has no Chinese source text'+(/[\u3400-\u9fff]/u.test(text)?': '+text:''));check(!/[\u3400-\u9fff]/u.test(await dialog.innerText()),'English change preview has no Chinese source text');await shot('webdav-english-review-mobile');}
            await dialog.locator('.drive-footer-actions .el-button').first().click();await dialog.waitFor({state:'hidden'});
            state.etagMode='none';await page.locator('[data-testid="webdav-sync-now"]').click();await dialog.waitFor();
            await chooseIntent('download');const restoreOnly=dialog.locator('[data-testid="webdav-sync-compatibility"]');
            const expectedWarning=JSON.parse(fs.readFileSync(path.join(__dirname,'../../src/core/i18n/messages/cloud-backup',language+'.json'),'utf8')).messages['settings.webdav.concurrentWarning'];
            check(await restoreOnly.isVisible() && (await restoreOnly.innerText()).trim()===expectedWarning,'compatibility warning is localized: '+language);
            check(await dialog.evaluate(el=>{const title=el.querySelector('.el-alert__title');return title.scrollWidth<=title.clientWidth && el.querySelector('.drive-review-title').getBoundingClientRect().top-el.querySelector('.drive-preview-notice').getBoundingClientRect().bottom>=20;}),'localized notice wraps without touching review content: '+language);
            check(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth),'compatibility preview fits narrow screen: '+language);
            if(language==='en-US') await shot('webdav-restore-only-english-mobile');
            await dialog.locator('.drive-footer-actions .el-button').first().click();await dialog.waitFor({state:'hidden'});state.etagMode='prop';
        }
        await savePatch({uiLanguage:'zh-CN',uiLanguageSetupCompleted:true,theme:'dark'});await page.reload({waitUntil:'domcontentloaded'});await navigate();await page.locator('[data-testid="webdav-sync-now"]').waitFor();await page.setViewportSize({width:1440,height:1000});await shot('webdav-dark-desktop');
        await page.locator('[data-testid="webdav-setup"]').click();await setup.waitFor();await page.locator('#webdav-username').fill('fixture-other');await page.locator('#webdav-password').fill('fixture-app-password');await page.locator('[data-testid="webdav-save"]').click();await setup.waitFor({state:'hidden'});
        check((await card.innerText()).includes('fixture-other') && !(await card.innerText()).includes('fixture-user') && !(await card.innerText()).includes('上次同步'),'changing connection shows current account without the old account or timestamp');
        await page.locator('[data-testid="webdav-setup"]').click();await setup.waitFor();await page.locator('[data-testid="webdav-clear"]').click();await page.locator('.el-message-box').getByRole('button',{name:'清除连接设置',exact:true}).click();await setup.waitFor({state:'hidden'});
        check(await page.locator('[data-testid="webdav-sync-now"]').count()===0 && state.content===headBackup,'clearing connection keeps cloud file and disables backup until configured');
        const final=await page.evaluate(() => chrome.runtime.sendMessage({type:'configStorageRead',key:'local:config'}));check(final.value.to==='de','clearing connection preserves device settings');
        check(report.consoleErrors.length===0,'no unhandled options page errors');report.ok=true;
    } catch (error) {primaryError=error;report.failure=error.message;throw error;}
    finally {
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
        await cleanup('WebDAV HTTP fixture', () => new Promise((resolve, reject) => {
  if (!server) return resolve();
  server.close(error => { if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error); else resolve(); });
}));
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
    console.log(JSON.stringify(report,null,2));
}
main().catch(error => {console.error(error.message);process.exitCode=1;});
