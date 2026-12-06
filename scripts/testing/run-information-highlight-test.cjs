#!/usr/bin/env node
/**
 * @file scripts/testing/run-information-highlight-test.cjs
 * 文件职责：在独立真实 Edge 中验证纯本地跨段 TF-IDF 智能高亮的页面保护、启停、动态正文、预览交互、旧配置迁移、PDF 与设置持久化。
 * 主要内容：通过现有后台无焦点浏览器 helper 加载本地扩展和只读正文 fixture，真实点击设置、原理说明、浅/深背景预览、高亮/原文对比、六套配色与三档浓度，以真实按键验证快捷键作用范围、点击翻译与旧 surprisal-local/qwen2.5-0.5b 配置自动归一，并验收 PDF 阅读器高亮与 Popup 隔离契约。
 * 模块边界：只清理本次 profile，全程零模型下载与零正文上传；不修改共享焦点策略，超时和断开均失败。
 */
'use strict';
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {createHash}=require('node:crypto');
const assert=require('node:assert/strict');
const support=require('../run-selection-trigger-test.cjs');
const {createRequire}=require('node:module');
const {guardBrowserClose,getGuardedBrowserPid}=require('./owned-browser-close.cjs');
const args={};
for(let i=2;i<process.argv.length;i++){
  const argument=process.argv[i];assert(argument.startsWith('--'),`Unexpected argument: ${argument}`);
  const field=argument.slice(2),next=process.argv[i+1];
  assert(next&&!next.startsWith('--'),`Missing --${field} value`);args[field]=next;i++;
}
for(const field of ['extension-dir','playwright-root','artifacts-dir']) assert(args[field],`Missing --${field}`);
const operationTimeout=Number(args['operation-timeout-ms']||30000);
assert(Number.isFinite(operationTimeout)&&operationTimeout>=1000,'--operation-timeout-ms must be at least 1000');
const {chromium}=createRequire(path.join(args['playwright-root'],'information-highlight.cjs'))('playwright');
const helper=require(args['focus-safe-helper']||'./focus-safe-browser.cjs');
const extensionDir=path.resolve(args['extension-dir']);
const artifacts=path.resolve(args['artifacts-dir']);
const manifest=JSON.parse(fs.readFileSync(path.join(extensionDir,'manifest.json'),'utf8'));
fs.mkdirSync(artifacts,{recursive:true});
const profileDir=fs.mkdtempSync(path.join(os.tmpdir(),'fluentread-information-highlight-'));
const report={ok:false,extensionDir,profileDir,stages:[],surface:'options-continuous-smart-highlight-group',build:extensionDir.endsWith('-dev')?'development':'production',
  suite:'pure-local-tfidf-information-highlight-settings-pages-and-pdf',
  evidence:'real-extension-controlled-pages',cases:[],screenshots:[],consoleErrors:[],persistenceCases:[],consoleWarnings:[],
  quickClose:false,crossPageSync:false,latestWriteWins:false,
  unverified:['Firefox browser execution','reading-speed benefit','arbitrary-site compatibility']};
const fixture=`<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>Information highlighting fixture</title>
<style>body{margin:0;background:#fafaf7;color:#24312b;font:18px/1.8 system-ui}main{max-width:760px;margin:40px auto;padding:24px}p{margin:20px 0}a{color:inherit}pre{background:#eee}#excluded{position:fixed;right:10px;bottom:10px}</style></head>
<body><main><h1>纯本地跨段 TF-IDF 与阅读辅助</h1>
<article id="article">${Array.from({length:240},(_,i)=>`<p data-paragraph="${i}">第 ${i+1} 段：浏览器<em>纯本地</em>分析正文，在 <a href="#source">阅读位置附近</a>优先计算跨段 TF-IDF 与词频稀有度。指标 ${100+i} ms 与主题词 Topic${i} 具有更高区分度，且绝不上传原文。Unicode 包含 e\u0301、👩🏽‍💻 和中文标点。</p>`).join('')}</article>
<div id="shadow-anchor"></div><pre id="code">const excludedCode = ['local', '关键词'];</pre>
<div contenteditable="true" id="editor">此处是可编辑的正文，不能参与评分。</div>
<button id="excluded">浏览器按钮排除项</button><p hidden>隐藏的正文文字</p></main>
<script>const root=document.querySelector('#shadow-anchor').attachShadow({mode:'open'});root.innerHTML='<p style="font:18px/1.8 system-ui">开放 Shadow DOM 的跨段 TF-IDF 正文需要正确定位 WebGPU 与 95% 指标。</p>';</script></body></html>`;
const server=http.createServer((_req,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');res.end(fixture);});
const save=()=>fs.writeFileSync(path.join(artifacts,'report.json'),JSON.stringify(report,null,2));
const delay=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
async function textRanges(page){return page.evaluate(()=>{
  const ranges=[];if(!CSS.highlights)return ranges;
  for(const [name,highlight]of CSS.highlights)if(name.includes('information'))
    for(const range of highlight)ranges.push({name,text:range.toString(),parent:range.startContainer.parentElement?.id||'',root:range.startContainer.getRootNode()===document?'document':'shadow'});
  return ranges;
});}
// 静态契约检查真实生产 Popup 入口及其本地模块图；不注入或替换浏览器 runtime API。
function popupSourceContract(){
  const repository=path.resolve(__dirname,'../..');
  const forbidden=/PopupInformationHighlight|createPopupInformationHighlight|informationHighlightActions|GET_INFORMATION_HIGHLIGHT_STATE|SET_INFORMATION_HIGHLIGHT_ENABLED|RETRY_INFORMATION_HIGHLIGHT|GET_INFORMATION_HIGHLIGHT_MODEL_STATUS|PREPARE_INFORMATION_HIGHLIGHT_MODEL|PAUSE_INFORMATION_HIGHLIGHT_MODEL|REMOVE_INFORMATION_HIGHLIGHT_MODEL|SCORE_INFORMATION_HIGHLIGHT/u;
  const sourceFiles=['src/app/popup/PopupApp.vue','src/app/popup/mount.ts','entrypoints/popup/main.ts'].map(relative=>{
    const source=fs.readFileSync(path.join(repository,relative),'utf8');assert(!forbidden.test(source),`Popup source still contains information highlighting: ${relative}`);
    return {path:relative,sha256:createHash('sha256').update(source).digest('hex')};
  });
  const htmlPath=path.join(extensionDir,manifest.action.default_popup),html=fs.readFileSync(htmlPath,'utf8');
  const pending=[...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gu)].map(match=>path.resolve(path.dirname(htmlPath),match[1].replace(/^\//u,'')));
  const seen=new Set(),productionFiles=[];
  while(pending.length){
    const file=pending.pop();if(seen.has(file))continue;seen.add(file);
    assert(file.startsWith(extensionDir+path.sep),'Popup module reference must stay inside this build');
    const source=fs.readFileSync(file,'utf8');assert(!forbidden.test(source),`Production Popup module still contains feature messages: ${path.relative(extensionDir,file)}`);
    productionFiles.push({path:path.relative(extensionDir,file),sha256:createHash('sha256').update(source).digest('hex')});
    const imports=[...source.matchAll(/\b(?:import|export)\s*(?:(?:\{[^}]*\}|\*[\w\s]*|\w+)\s*from\s*)?["']([^"']+)["']/gu),...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/gu)];
    for(const match of imports){const specifier=match[1].split('?')[0];if(!specifier.endsWith('.js'))continue;
      if(specifier.startsWith('.'))pending.push(path.resolve(path.dirname(file),specifier));
      else if(specifier.startsWith('/'))pending.push(path.resolve(extensionDir,specifier.slice(1)));
    }
  }
  assert(productionFiles.length>0,'Production Popup script graph must be inspected');
  return {evidence:'current-popup-source-and-production-static-js-graph; real DOM is checked separately; no runtime message interception',sourceFiles,productionFiles};
}
(async()=>{
  let session,primaryError,focusTimer,focusError,focusMonitor,browserPid,fatalError,cleanupStarted=false;
  let rejectFatal;const fatal=new Promise((_,reject)=>{rejectFatal=reject;});void fatal.catch(()=>{});
  function checkpoint(name,state,extra={}){
    const entry={name,state,at:Date.now(),...extra};report.stage=entry;report.stages.push(entry);
    if(focusMonitor)report.focusEvents=[...focusMonitor.events];save();
  }
  function failImmediately(error,kind){
    fatalError||=error;primaryError||=fatalError;report.ok=false;report.error=primaryError.stack||String(primaryError);
    report[`${kind}Error`]=error.stack||String(error);if(focusMonitor)report.focusEvents=[...focusMonitor.events];save();rejectFatal(fatalError);
    void session?.close().catch(closeError=>{report.asynchronousCloseError=String(closeError);save();});
  }
  async function step(name,action,milliseconds=operationTimeout,{ignoreFatal=false}={}){
    checkpoint(name,'before');let timer;
    try{
      const operation=Promise.resolve().then(action),timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{
        const error=new Error(`Runner stage timed out after ${milliseconds}ms: ${name}`);error.code='INFORMATION_HIGHLIGHT_TEST_TIMEOUT';reject(error);
      },milliseconds);});
      const result=await Promise.race(ignoreFatal?[operation,timeout]:[operation,timeout,fatal]);checkpoint(name,'after');return result;
    }catch(error){
      primaryError||=fatalError||error;report.ok=false;report.error=primaryError.stack||String(primaryError);checkpoint(name,'failed',{error:error.stack||String(error)});throw error;
    }finally{clearTimeout(timer);}
  }
  const shot=(page,name)=>step(`screenshot:${name}`,async()=>{
    const file=`${name}.png`;await page.screenshot({path:path.join(artifacts,file),caret:'initial',timeout:15000});report.screenshots.push(file);
  },20000);
  try{
    report.popupSourceContract=await step('popup-source-contract',()=>popupSourceContract());
    await step('fixture-server-listen',()=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);}));
    const fixtureUrl=`http://127.0.0.1:${server.address().port}/article`;
    focusMonitor=helper.startFocusEventMonitor({onEvent(event){
      report.focusEvents=[...focusMonitor.events];save();
      if(browserPid&&event.pid===browserPid){focusError=new Error('Owned browser activated during continuous native focus observation');failImmediately(focusError,'focus');}
    },onError(error){focusError=error;failImmediately(error,'focusObserver');}});
    report.focusObserver=await step('native-focus-observer-ready',()=>focusMonitor.ready,35000);
    const launching=helper.launchFocusSafePersistentContext({chromium,profileDir,background:true,headless:false,displayTarget:'secondary',
      browserPath:args['browser-path']||'/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',viewport:{width:1440,height:1000},timeout:30000,
      browserArgs:[`--disable-extensions-except=${extensionDir}`,`--load-extension=${extensionDir}`,'--no-first-run','--no-default-browser-check']});
    void launching.then(async late=>{if(!session&&(cleanupStarted||fatalError)){guardBrowserClose(late,profileDir);try{await late.close();report.lateLaunchCleanup='guarded-close-complete';}catch(error){report.lateLaunchCleanupError=String(error);}save();}},()=>{});
    session=await step('browser-launch',()=>launching,90000);guardBrowserClose(session,profileDir);
    Object.assign(report,{launchMode:session.launchMode,focusPolicy:session.focusPolicy,windowPlacement:session.windowPlacement});
    assert.equal(session.launchMode,'macos-background-cdp');assert.equal(session.focusPolicy,'launchservices-no-foreground');
    assert.equal(session.windowPlacement.mode,'background-visible-no-focus');assert.equal(session.windowPlacement.browserFrontmost,false);
    browserPid=await step('browser-owned-pid',()=>getGuardedBrowserPid(session));report.browserPid=browserPid;report.focusSamples=[];
    if(focusMonitor.events.some(event=>event.pid===browserPid)){focusError=new Error('Owned browser activated during launch');failImmediately(focusError,'focus');throw focusError;}
    const context=session.context;context.setDefaultTimeout(15000);
    context.browser().on('disconnected',()=>{
      report.browserDisconnected={at:Date.now(),expectedCleanup:cleanupStarted};save();
      if(!cleanupStarted)failImmediately(new Error('Owned browser disconnected before validation completed'),'browserDisconnect');
    });
    const checkFocus=async()=>{
      const front=await helper.queryMacFrontmostApplication();report.focusSamples.push({at:Date.now(),pid:front?.pid,name:front?.name});
      if(focusMonitor.error)throw focusMonitor.error;if(focusError)throw focusError;
      if(!front||front.pid===browserPid){focusError=new Error('Focus protection stopped the owned test browser');throw focusError;}
    };
    await step('initial-focus-check',()=>checkFocus());
    for(let i=0;i<5;i++){await delay(200);await step(`launch-stable-focus:${i}`,()=>checkFocus());}
    let checking=false;
    focusTimer=setInterval(()=>{if(checking)return;checking=true;void checkFocus().catch(error=>{focusError||=error;failImmediately(error,'focus');}).finally(()=>{checking=false;});},500);
    let bootstrap=context.pages().find(page=>page.url().startsWith('about:blank#fluentread-background-'));
    function observePage(page){
      if(page.__informationHighlightObserved)return;page.__informationHighlightObserved=true;
      page.on('pageerror',error=>{report.consoleErrors.push({surface:page.url(),message:error.message});save();});
      page.on('console',message=>{if(message.type()==='warning'&&page.url().startsWith('chrome-extension://'))report.consoleWarnings.push({surface:page.url(),message:message.text()});});
    }
    const navigate=(page,url,name)=>step(`navigate:${name}`,()=>page.goto(url,{timeout:30000}),35000);
    const activate=(page,name)=>step(`activate-owned-tab:${name}`,async()=>{await helper.activateExtensionTabWithoutForeground(context,page);await checkFocus();});
    const open=async(url,name)=>{
      await step(`focus-before-open:${name}`,()=>checkFocus());
      const page=bootstrap||await step(`create-target:${name}`,()=>helper.newPageWithoutForeground(context,30000),45000);bootstrap=null;observePage(page);
      await navigate(page,url,name);await step(`focus-after-open:${name}`,()=>checkFocus());return page;
    };
    const expectedId=manifest.key?createHash('sha256').update(Buffer.from(manifest.key,'base64')).digest('hex').slice(0,32).replace(/[0-9a-f]/g,c=>String.fromCharCode(97+parseInt(c,16))):null;
    const workerPrefix=expectedId?`chrome-extension://${expectedId}/`:'chrome-extension://';
    const worker=await step('extension-worker',async()=>context.serviceWorkers().find(value=>value.url().startsWith(workerPrefix))||context.waitForEvent('serviceworker',{predicate:value=>value.url().startsWith(workerPrefix),timeout:30000}));
    worker.on('console',message=>{if(message.type()==='error'){report.consoleErrors.push({surface:'worker',message:message.text()});save();}});
    const origin=`chrome-extension://${new URL(worker.url()).host}`,optionsUrl=`${origin}/${manifest.options_page||manifest.options_ui.page}#settings-translation`,popupUrl=`${origin}/${manifest.action.default_popup}`;
    let control=await open(optionsUrl,'options');await activate(control,'options');
    const waitSettings=page=>step('settings-group-ready',()=>page.locator('#information-highlight-settings').waitFor());
    const patchConfig=patch=>step('fixture-config-patch',()=>support.patchStoredConfig(control,patch));
    const openHighlightSettings=page=>step('open-smart-highlight-disclosure',async()=>{
      await waitSettings(page);
      const card=page.locator('#information-highlight-settings');await card.scrollIntoViewIfNeeded();
      const summary=card.locator('.settings-disclosure-summary');
      if(!(await card.evaluate(el=>Boolean(el.open))))await summary.click();
      await card.locator('[data-testid="information-highlight-preview"]').waitFor();
      assert.equal(await card.locator('[data-information-highlight-mode-select],[data-testid="information-highlight-model-card"],[data-information-highlight-models]').count(),0,'Pure-local settings must render no mode selector or model cards');
    });
    const settingButton=async(selector,name,{click=true}={})=>step(`settings-control:${name}`,async()=>{
      const fullSelector=`#information-highlight-settings ${selector}`,button=control.locator(fullSelector);await button.waitFor();await button.scrollIntoViewIfNeeded();
      await control.waitForFunction(sel=>{const element=document.querySelector(sel);return element&&!element.disabled;},fullSelector,{timeout:15000});assert(await button.isEnabled());
      const metrics=await button.evaluate(element=>{const rect=element.getBoundingClientRect(),hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);return{rect:rect.toJSON(),viewport:{width:innerWidth,height:innerHeight},hit:hit===element||element.contains(hit),label:element.textContent.trim(),visibility:document.visibilityState};});
      assert(metrics.rect.width>0&&metrics.rect.height>0&&metrics.rect.x>=0&&metrics.rect.y>=0&&metrics.rect.right<=metrics.viewport.width+1&&metrics.rect.bottom<=metrics.viewport.height+1&&metrics.hit&&metrics.visibility==='visible','Settings control must be visible and clickable after normal scrolling');
      if(click)await control.mouse.click(metrics.rect.x+metrics.rect.width/2,metrics.rect.y+metrics.rect.height/2);return metrics;
    });

    await patchConfig({on:true,disableFloatingBall:false,uiLanguage:'zh-CN',uiLanguageSetupCompleted:true,theme:'light',selectionTranslatorMode:'disabled',disableSelectionTranslator:true,
      informationHighlight:{enabled:false,hotkey:'Alt+H',hotkeyEnabled:true,mode:'keywords',density:'medium',color:'amber',style:'heatmap',intensity:'standard'}});
    await openHighlightSettings(control);
    // 1. 验证划词翻译关闭时的内联提示与浅/深背景预览切换
    await step('selection-disabled-inline-hint-visible',()=>control.locator('#information-highlight-settings [data-information-highlight-selection-disabled-hint]').waitFor());
    await settingButton('button[data-information-highlight-preview-surface="dark"]','preview-dark-surface');
    assert.equal(await control.locator('#information-highlight-settings [data-testid="information-highlight-preview"]').getAttribute('data-information-highlight-preview-surface'),'dark');
    await step('preview-dark-transition-settled',()=>control.waitForFunction(()=>{const el=document.querySelector('#information-highlight-settings .highlight-preview-page');return Boolean(el&&getComputedStyle(el).backgroundColor==='rgb(19, 24, 34)');},null,{timeout:5000}));
    await shot(control,'settings-preview-dark');
    await settingButton('button[data-information-highlight-preview-surface="light"]','preview-light-surface');
    assert.equal(await control.locator('#information-highlight-settings [data-testid="information-highlight-preview"]').getAttribute('data-information-highlight-preview-surface'),'light');
    await delay(250);
    await step('preview-light-transition-settled',()=>control.waitForFunction(()=>{const el=document.querySelector('#information-highlight-settings .highlight-preview-page');return Boolean(el&&getComputedStyle(el).backgroundColor!=='rgb(19, 24, 34)');},null,{timeout:5000}));
    await shot(control,'settings-preview-light');
    report.cases.push({id:'pure-local-settings-preview-surface-and-selection-hint'});
    await patchConfig({selectionTranslatorMode:'bilingual',disableSelectionTranslator:false});
    await step('selection-disabled-inline-hint-hidden',()=>control.locator('#information-highlight-settings [data-information-highlight-selection-disabled-hint]').waitFor({state:'hidden'}));

    // 2. 验证历史 surprisal-local + qwen2.5-0.5b 配置经生产持久化自动归一为纯本地 keywords 并保留阅读偏好
    const beforeLegacy=await support.readStoredConfig(control);
    const legacyInput={enabled:true,hotkey:'Alt+H',hotkeyEnabled:true,mode:'surprisal-local',model:'qwen2.5-0.5b',density:'medium',color:'blue',style:'heatmap',intensity:'standard'};
    const legacyResp=await step('legacy-surprisal-config-through-persist',()=>control.evaluate(({current,legacy})=>chrome.runtime.sendMessage({type:'persistConfig',config:{...current,informationHighlight:legacy},clientId:'information-highlight-legacy-fallback',sequence:1,baseRevision:current.__fluentConfigRevision}),{current:beforeLegacy,legacy:legacyInput}));
    assert.equal(legacyResp?.success,true,JSON.stringify(legacyResp));
    const normalized=(await support.readStoredConfig(control)).informationHighlight;
    assert.equal(normalized.mode,'keywords');assert.equal(Object.hasOwn(normalized,'model'),false);
    assert.equal(normalized.enabled,true);assert.equal(normalized.color,'blue');assert.equal(normalized.density,'medium');
    report.persistenceCases.push({id:'legacy-surprisal-qwen-config-auto-normalizes-to-keywords',input:legacyInput,actual:normalized});
    await patchConfig({informationHighlight:{enabled:false,hotkey:'Alt+H',hotkeyEnabled:true,mode:'keywords',density:'medium',color:'amber',style:'heatmap',intensity:'standard'}});

    // 3. 网页端快捷键开关、自动高亮、DOM 保护、排除区、Shadow DOM、动态正文与滚动
    const page=await open(fixtureUrl,'article');await activate(page,'article');
    await step('article-content-ready',()=>page.waitForFunction(()=>Boolean(document.querySelector('#fluent-read-floating-ball-container')),null,{timeout:30000}));
    const tabId=await step('article-tab-id',()=>control.evaluate(async url=>(await chrome.tabs.query({})).find(tab=>tab.url===url)?.id,fixtureUrl));assert(Number.isInteger(tabId));
    const send=(type,extra={})=>step(`article-rpc:${type}`,()=>control.evaluate(async({tabId,type,extra})=>chrome.tabs.sendMessage(tabId,{type,...extra}),{tabId,type,extra}));
    const initial=await send('GET_INFORMATION_HIGHLIGHT_STATE');assert.equal((initial.state||initial).enabled,false);
    const paintedNow=()=>page.evaluate(()=>[...CSS.highlights].filter(([name])=>name.startsWith('fluentread-information-highlight')).reduce((total,[,paint])=>total+paint.size,0));
    await step('hotkey-toggle-on',()=>page.keyboard.press('Alt+KeyH'));
    await step('hotkey-paints-current-page',()=>page.waitForFunction(()=>[...CSS.highlights].some(([name,paint])=>name.startsWith('fluentread-information-highlight')&&paint.size>0),null,{timeout:30000}));
    const hotkeyRanges=await step('hotkey-range-count',paintedNow);assert(hotkeyRanges>0);
    await step('hotkey-on-notice',()=>page.waitForFunction(()=>(document.querySelector('#fluent-read-page-notice-host')?.shadowRoot?.textContent||'').includes('智能高亮已开启'),null,{timeout:15000}));
    await step('hotkey-toggle-off',()=>page.keyboard.press('Alt+KeyH'));
    await step('hotkey-clears-current-page',()=>page.waitForFunction(()=>![...CSS.highlights.keys()].some(name=>name.startsWith('fluentread-information-highlight')),null,{timeout:30000}));
    await step('hotkey-off-notice',()=>page.waitForFunction(()=>(document.querySelector('#fluent-read-page-notice-host')?.shadowRoot?.textContent||'').includes('智能高亮已关闭'),null,{timeout:15000}));
    report.cases.push({id:'hotkey-toggles-current-page-instantly-with-notice',hotkeyRanges});

    const autoSwitch=control.locator('#information-highlight-settings [data-information-highlight-enabled]').first();
    await activate(control,'auto-switch');
    await step('settings-auto-switch-on',async()=>{await autoSwitch.scrollIntoViewIfNeeded();await autoSwitch.click();});
    await step('auto-switch-paints-open-page',()=>page.waitForFunction(()=>[...CSS.highlights].some(([name,paint])=>name.startsWith('fluentread-information-highlight')&&paint.size>0),null,{timeout:30000}));
    await step('auto-switch-reload-page',()=>page.reload({timeout:30000}),35000);
    await step('auto-switch-paints-after-reload',()=>page.waitForFunction(()=>[...CSS.highlights].some(([name,paint])=>name.startsWith('fluentread-information-highlight')&&paint.size>0),null,{timeout:30000}));
    await step('settings-auto-switch-off',()=>autoSwitch.click());
    await step('auto-switch-clears-page',()=>page.waitForFunction(()=>![...CSS.highlights.keys()].some(name=>name.startsWith('fluentread-information-highlight')),null,{timeout:30000}));
    await step('article-source-snapshot',()=>page.evaluate(()=>{window.__highlightFixture={nodes:[...document.querySelectorAll('#article p,#article em,#article a')],html:document.querySelector('#article').innerHTML,text:document.querySelector('#article').textContent,rect:document.querySelector('#article').getBoundingClientRect().toJSON()};}));
    await send('SET_INFORMATION_HIGHLIGHT_ENABLED',{enabled:true});
    await step('tfidf-paint',()=>page.waitForFunction(()=>CSS.highlights&&[...CSS.highlights].some(([name,highlight])=>name.includes('information')&&highlight.size>0),null,{timeout:30000}));
    let ranges=await step('tfidf-ranges',()=>textRanges(page));assert(ranges.length>0);assert(ranges.every(range=>!['code','editor','excluded'].includes(range.parent)));
    const protection=await step('article-source-protection',()=>page.evaluate(()=>{const before=window.__highlightFixture,article=document.querySelector('#article');return{textSame:before.text===article.textContent,htmlSame:before.html===article.innerHTML,nodeIdentity:before.nodes.every(node=>node.isConnected),rect:article.getBoundingClientRect().toJSON(),before:before.rect};}));
    assert(protection.textSame&&protection.htmlSame&&protection.nodeIdentity);assert.deepEqual(protection.rect,protection.before);
    report.cases.push({id:'tfidf-original-node-and-geometry-preservation',ranges:ranges.length,protection});await shot(page,'tfidf-page');

    // 4. 验证点击高亮词翻译开关持久化
    await activate(control,'click-to-translate');
    const clickSwitch=control.locator('#information-highlight-settings [data-information-highlight-click-to-translate]').first();
    await step('click-to-translate-on',async()=>{await clickSwitch.scrollIntoViewIfNeeded();await clickSwitch.click();});
    await step('click-to-translate-stored',async()=>{for(const deadline=Date.now()+8000;;){if((await support.readStoredConfig(control)).informationHighlight.clickToTranslate===true)return;assert(Date.now()<deadline,'clickToTranslate was not persisted');await delay(100);}},12000);
    report.cases.push({id:'click-to-translate-persisted'});

    // 5. 验证 Popup 隔离契约与多端尺寸布局
    const popup=await open(popupUrl,'ordinary-popup');
    for(const layout of [{width:400,language:'zh-CN',theme:'light',name:'popup-400-zh'},{width:320,language:'zh-CN',theme:'light',name:'popup-320-zh'},{width:400,language:'en-US',theme:'light',name:'popup-400-en'},{width:400,language:'en-US',theme:'dark',name:'popup-400-en-dark'}]){
      await patchConfig({uiLanguage:layout.language,theme:layout.theme});
      await step(`popup-size:${layout.name}`,()=>popup.setViewportSize({width:layout.width,height:600}));await navigate(popup,popupUrl,layout.name);await activate(popup,layout.name);
      await step(`popup-ready:${layout.name}`,()=>popup.locator('.popup-shell').waitFor());await delay(500);
      const absence=await step(`popup-absence:${layout.name}`,()=>popup.evaluate(()=>({
        selectors:[...document.querySelectorAll('[data-popup-quick-feature="highlight"],[data-popup-feature="information-highlight"],[data-information-highlight-drawer],[data-information-highlight-enabled],[data-information-highlight-mode-select],[data-testid*="information-highlight"]')].map(element=>element.outerHTML),
        featureWords:/智能高亮|Smart Highlighting|信息高亮|Information highlight/iu.test(document.body.innerText),width:innerWidth,scrollWidth:document.documentElement.scrollWidth,
      })));
      assert.equal(absence.selectors.length,0);assert.equal(absence.featureWords,false);assert(absence.scrollWidth<=layout.width+1);
      report.cases.push({id:`${layout.name}-no-information-highlight`,absence});
    }
    await patchConfig({uiLanguage:'zh-CN',theme:'light'});await activate(control,'settings-preferences');
    for(const color of ['rose','amber','mint','blue','violet','slate']){
      await settingButton(`[data-information-highlight-color="${color}"]`,`palette-${color}`);
      await step(`palette-stored:${color}`,async()=>{for(const deadline=Date.now()+8000;;){if((await support.readStoredConfig(control)).informationHighlight.color===color)return;assert(Date.now()<deadline);await delay(100);}},12000);
    }
    await settingButton('[data-information-highlight-density="high"]','density-high');
    await settingButton('[data-information-highlight-intensity="strong"]','intensity-strong');
    await settingButton('[data-information-highlight-style="underline"]','style-underline');
    await step('preferences-stored-before-reload',async()=>{for(const deadline=Date.now()+8000;;){const stored=(await support.readStoredConfig(control)).informationHighlight;if(stored.color==='slate'&&stored.density==='high'&&stored.intensity==='strong'&&stored.style==='underline')return;assert(Date.now()<deadline,`Preferences not persisted: ${JSON.stringify(stored)}`);await delay(100);}},12000);
    await step('settings-reload-after-preferences',()=>control.reload({timeout:30000}),35000);await openHighlightSettings(control);
    for(const [selector,value]of [['color','slate'],['density','high'],['intensity','strong'],['style','underline']])assert.equal(await control.locator(`[data-information-highlight-${selector}="${value}"]`).getAttribute('aria-pressed'),'true');
    const crossPage=await support.readStoredConfig(popup);assert.equal(crossPage.informationHighlight.color,'slate');
    report.latestWriteWins=true;report.crossPageSync=true;report.quickClose=true;
    report.persistenceCases.push({id:'settings-preferences-reload-and-cross-page-sync',preferences:crossPage.informationHighlight});
    for(const width of [1440,820,390]){
      await step(`settings-layout-size:${width}`,()=>control.setViewportSize({width,height:1000}));await control.locator('#information-highlight-settings').scrollIntoViewIfNeeded();
      const metrics=await control.evaluate(()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth}));
      assert(metrics.scrollWidth<=width+1);report.cases.push({id:`settings-layout-${width}`,metrics});await shot(control,`settings-${width}`);
    }
    await control.setViewportSize({width:1440,height:1000});

    // 5.5 验证端侧 AI 资源中心已完全移除智能高亮 / Qwen2.5 引擎（仅检查 DOM，不触发下载或推理）
    const advancedUrl=`${origin}/${manifest.options_page||manifest.options_ui.page}?target=edge-ai-resource-hub#settings-advanced`;
    await navigate(control,advancedUrl,'edge-ai-resource-hub');await activate(control,'edge-ai-resource-hub');
    const edgeHub=control.locator('#edge-ai-resource-hub');await step('edge-ai-resource-hub-ready',()=>edgeHub.waitFor());
    await edgeHub.scrollIntoViewIfNeeded();
    await step('edge-ai-resource-hub-skeleton-hidden',()=>edgeHub.locator('[data-testid="edge-hub-skeleton"]').waitFor({state:'hidden',timeout:15000}));
    await step('edge-ai-resource-hub-loaded',()=>control.waitForFunction(()=>{const el=document.querySelector('#edge-ai-resource-hub');return Boolean(el&&!el.querySelector('[data-testid="edge-hub-skeleton"]')&&(el.querySelectorAll('[data-engine-group]').length>0||el.querySelector('[data-testid="edge-hub-error"]')));},null,{timeout:15000}));
    const edgeHubCheck=await step('edge-ai-resource-hub-no-highlight-engine',()=>edgeHub.evaluate(el=>({
      errorCount:el.querySelectorAll('[data-testid="edge-hub-error"]').length,
      errorText:el.querySelector('[data-testid="edge-hub-error"]')?.textContent?.trim()||'',
      engines:[...el.querySelectorAll('[data-engine-group]')].map(node=>node.getAttribute('data-engine-group')).sort(),
      highlightSelectors:el.querySelectorAll('[data-engine-segment="information-highlight"],[data-engine-dot="information-highlight"],[data-engine-group="information-highlight"],[data-engine-id="information-highlight"]').length,
      hasRetired:/information-highlight|qwen2\.5|智能高亮|Smart Highlight/iu.test(el.innerText),
    })));
    assert.equal(edgeHubCheck.errorCount,0,`Edge AI Resource Hub must load without error: ${edgeHubCheck.errorText}`);
    assert.deepEqual(edgeHubCheck.engines,['local-asr','local-ocr','local-translation','local-tts']);
    assert.equal(edgeHubCheck.highlightSelectors,0,'Edge AI Resource Hub must not render information-highlight selectors');
    assert.equal(edgeHubCheck.hasRetired,false,'Edge AI Resource Hub must not mention Smart Highlight or Qwen2.5');
    report.cases.push({id:'edge-ai-resource-hub-excludes-smart-highlight',...edgeHubCheck});
    await shot(control,'edge-ai-resource-hub');

    // 6. PDF 阅读器全文 TF-IDF 高亮与文本层保护
    await patchConfig({informationHighlight:{enabled:false,hotkey:'Alt+H',hotkeyEnabled:true,mode:'keywords',density:'medium',color:'amber',style:'heatmap',intensity:'standard'}});
    const documentReader=control;await navigate(documentReader,`${origin}/document.html`,'pdf-reader');await activate(documentReader,'pdf-reader');
    await step('pdf-drop-zone',()=>documentReader.locator('.file-drop-zone').waitFor());
    const {PDFDocument,StandardFonts}=require('pdf-lib'),pdf=await PDFDocument.create(),pdfPage=pdf.addPage([595,842]),font=await pdf.embedFont(StandardFonts.Helvetica);
    ['Cross-paragraph TF-IDF highlights WebGPU pipelines locally without uploading.','Information highlighting preserves original PDF layout and WCAG dark contrast.','Important terms, acronyms, and 95% coverage metrics stand out immediately.'].forEach((line,index)=>pdfPage.drawText(line,{font,x:44,y:748-index*32,size:12}));
    const pdfBytes=Buffer.from(await pdf.save());
    await step('pdf-upload',()=>documentReader.locator('input[type=file]').setInputFiles({name:'information-highlight-fixture.pdf',mimeType:'application/pdf',buffer:pdfBytes}));
    await step('pdf-confirm-enter-reader',async()=>{const confirmButton=documentReader.locator('[data-testid="landing-confirm-enter"]').first();await confirmButton.waitFor({timeout:30000});await confirmButton.click();});
    await step('pdf-workspace',()=>documentReader.locator('.workspace-heading h1').filter({hasText:'information-highlight-fixture.pdf'}).waitFor({timeout:60000}),65000);
    await step('pdf-open-reading',()=>documentReader.getByRole('button',{name:'阅读',exact:true}).click());
    const textLayer=documentReader.locator('[data-fluentread-pdf-text]').first();await step('pdf-text-layer',()=>textLayer.locator('span').first().waitFor({timeout:30000}));
    const pdfToggle=documentReader.locator('.pdf-information-highlight');assert(await pdfToggle.isEnabled());assert.equal(await pdfToggle.getAttribute('aria-pressed'),'false');
    const pdfBefore=await textLayer.evaluate(element=>{window.__pdfInfoSource=[...element.querySelectorAll('span')].map(span=>span.firstChild);return{html:element.innerHTML,text:element.textContent,rect:element.getBoundingClientRect().toJSON()};});
    await step('pdf-tfidf-enable',()=>pdfToggle.click());await step('pdf-tfidf-paint',()=>documentReader.waitForFunction(()=>[...CSS.highlights].some(([name,paint])=>name.startsWith('fluentread-information-highlight')&&paint.size>0),null,{timeout:30000}));
    const pdfRanges=await step('pdf-tfidf-ranges',()=>textRanges(documentReader));assert(pdfRanges.length>0);
    const pdfAfter=await textLayer.evaluate(element=>({html:element.innerHTML,text:element.textContent,rect:element.getBoundingClientRect().toJSON(),sameNodes:window.__pdfInfoSource.every(node=>node.isConnected&&element.contains(node))}));
    assert.equal(pdfBefore.html,pdfAfter.html);assert.equal(pdfBefore.text,pdfAfter.text);assert.deepEqual(pdfBefore.rect,pdfAfter.rect);assert(pdfAfter.sameNodes);
    report.cases.push({id:'pdf-tfidf-native-text-layer-preservation',ranges:pdfRanges.length,protection:pdfAfter});await shot(documentReader,'pdf-tfidf');
    await step('pdf-tfidf-disable',()=>pdfToggle.click());assert.equal((await textRanges(documentReader)).length,0);report.cases.push({id:'pdf-disable-clears'});

    await step('final-focus-check',()=>checkFocus());assert(!fatalError);assert.equal(report.consoleErrors.length,0,JSON.stringify(report.consoleErrors));
    assert(!report.consoleWarnings.some(item=>item.message.includes('Failed to resolve component')),JSON.stringify(report.consoleWarnings));report.ok=true;checkpoint('validation-complete','after');
  }catch(error){
    primaryError||=fatalError||error;report.ok=false;report.error=primaryError.stack||String(primaryError);if(focusMonitor)report.focusEvents=[...focusMonitor.events];save();
    if(session&&!fatalError)for(const [index,page]of session.context.pages().entries())try{
      await step(`failure-diagnostics:${index}`,async()=>{report.diagnostics??=[];report.diagnostics.push({url:page.url(),text:(await page.locator('body').innerText({timeout:3000})).slice(0,15000)});},5000,{ignoreFatal:true});
      await shot(page,`failure-surface-${index}`);
    }catch{}
  }finally{
    cleanupStarted=true;if(focusTimer)clearInterval(focusTimer);checkpoint('cleanup','before');
    if(session)try{await step('cleanup-owned-browser',()=>session.close(),15000,{ignoreFatal:true});report.browserCloseReceipt='shared-guard-fulfilled';}
    catch(error){report.cleanupError=String(error);report.ok=false;primaryError||=error;save();}
    else if(report.stages.some(entry=>entry.name==='browser-launch'))report.retainedProfileReason='Launch did not return an owned session';
    if(focusMonitor){report.focusEvents=[...focusMonitor.events];try{await step('cleanup-focus-observer',()=>focusMonitor.stop(),10000,{ignoreFatal:true});}
      catch(error){report.focusObserverCleanupError=String(error);report.ok=false;primaryError||=error;save();}
      if(focusMonitor.error){report.focusObserverError=String(focusMonitor.error);report.ok=false;primaryError||=focusMonitor.error;save();}}
    if(server.listening)try{await step('cleanup-fixture-server',()=>new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve())),5000,{ignoreFatal:true});}
    catch(error){report.serverCleanupError=String(error);report.ok=false;primaryError||=error;server.closeAllConnections?.();save();}
    if(report.browserCloseReceipt==='shared-guard-fulfilled')try{
      await step('cleanup-owned-profile',()=>fs.rmSync(profileDir,{recursive:true,force:true}),15000,{ignoreFatal:true});report.profileRemoved=true;
    }catch(error){report.profileCleanupError=String(error);report.ok=false;primaryError||=error;save();}
    checkpoint('cleanup','after');save();
  }
  console.log(JSON.stringify({ok:report.ok,cases:report.cases.length,report:path.join(artifacts,'report.json'),error:report.error}));
  if(primaryError)process.exitCode=1;
})();
