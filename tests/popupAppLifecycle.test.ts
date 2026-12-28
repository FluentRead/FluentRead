/**
 * @file tests/popupAppLifecycle.test.ts
 * 文件职责：执行实际 Popup 与站点按钮客户端模板，验证生命周期、页面竞态、缓存事件及焦点归属。
 * 主要内容：保持真实 Vue/KeepAlive、缓存和诊断模板，受控浏览器、持久化及展示端口覆盖延迟回复、失活、消息来源、诊断动作失败、状态切换、抽屉和弹窗；Safari 授权覆盖焦点复查与首次点击、旧许可重验和迟到读取隔离；真实服务选择子组件以布局端口验证键盘恢复时仅修正所属 scroller 的搜索外框；网站、显示模式和全局译文字体保存执行真实共享 store，验证同 tick 草稿捕获、关闭交接、外部同步与在途确认的字段归属。
 * 模块边界：Linkedom 保留节点/事件树，动画、Element Plus、外部存储和浏览器为受控端口，普通 UI 用例控制保存端口；真实样式与浏览器流程另行验证。
 */
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import * as runtime from 'vue'
import {parseHTML} from 'linkedom'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {Config, normalizeConfig} from '@/src/core/config/model'
import {projectPopupViewModel} from '@/src/app/background/popupViewModelMirror'
import type {PopupViewModelV1} from '@/src/core/config/popupViewModel'
import {zhCNMessages} from '@/src/core/i18n/messages/zh-CN'
import {getThunderbirdPopupMessages, thunderbirdPopupMessages} from '@/src/core/i18n/messages/thunderbirdPopup'
import {enUSMessages} from '@/src/core/i18n/messages/en-US'
import {extractConfigCredentials, sanitizeConfigCredentials} from '@/src/core/config/credentials'
import type {ConfigStoragePort} from '@/src/platform/storage/configStorage'
import {createPopupTabSource} from '@/src/app/popup/sourceTab'

vi.mock('vue', async importOriginal => {
  const actual = await importOriginal<typeof import('vue')>();
  return {...actual, Transition: actual.defineComponent({setup: (_, {slots}) => () => slots.default?.()})};
});
let fixture:{capabilities:Record<string,unknown>;ready:Promise<void>;browserLocale?:()=>unknown;darkMode:{matches:boolean;onchange:null|(()=>void)}},persistencePort:ConfigStoragePort
const displayPort={setup:(_:unknown,{attrs,slots}:any)=>()=>runtime.h('div',attrs,slots.default?.())}
let app:import('vue').App,document:Document,win:any,state:Record<string,any>,focused:Element|null,shown:import('vue').Ref<boolean>,events:Map<Element,Record<string,any>>
let viewport:HTMLElement & {width:number;height:number;offsetLeft:number;offsetTop:number},viewportFrames:Map<number,FrameRequestCallback>
let executeServicePicker=false
function flushViewport(){const pending=[...viewportFrames.values()];viewportFrames.clear();for(const callback of pending)callback(0)}
const readAccess=vi.fn(),requestAccess=vi.fn()
const hasOriginAccess=vi.fn(),requestOriginAccess=vi.fn()
let permissionEvents:Set<(change:'added'|'removed')=>void>
let locale:import('vue').Ref<string>,bundleRevision:import('vue').Ref<number>,localized:boolean,englishLoaded:boolean
const catalogs:Record<string,Readonly<Record<string,string>>>={'zh-CN':zhCNMessages,'en-US':enUSMessages}
function permissionEvent(kind:'added'|'removed'){for(const listener of permissionEvents)listener(kind)}
function permissionText(key:string,params:Record<string,unknown>={}){void bundleRevision.value;if(!localized)return key;const id=locale.value==='en-US'&&englishLoaded?'en-US':'zh-CN';let text=catalogs[id][key]||key;for(const[k,v]of Object.entries(params))text=text.replaceAll('{'+k+'}',String(v));return text}
const close=vi.fn(),noticeFocus=vi.fn(),patches=vi.fn(),handoff=vi.fn(),getTab=vi.fn(),getSourceTab=vi.fn(),send=vi.fn(),createTab=vi.fn(),openOptions=vi.fn(),runtimeSend=vi.fn(),reloadTab=vi.fn(),openSidepanel=vi.fn(),isAllowedFileSchemeAccess=vi.fn()
const applyInterfaceSkinMock=vi.fn(),applyInterfaceReducedMotionMock=vi.fn(),persistPopupStartupAppearanceMock=vi.fn(),resolveRuntimeInterfaceSkinMock=vi.fn((skin:unknown,_mode?:unknown,_options?:{forceReroll?:boolean})=>skin||'default')
let config:Config,subscribe:(value:Config)=>void,vmSubscribe:(value:PopupViewModelV1)=>void,vmRevision=1,tabEvents:Record<string,Set<(...args:any[])=>void>>,runtimeEvents:Set<(...args:any[])=>void>
type ConfigStore = typeof import('@/src/services/config/store')
type ConfigSender = NonNullable<Parameters<ConfigStore['requestConfigPatch']>[1]>
type ConfigWireMessage = Parameters<ConfigSender>[0]
type ConfigBatchSender = Parameters<ConfigStore['handoffPendingConfigPatches']>[1]
type ConfigBatchWireMessage = Parameters<ConfigBatchSender>[0]
let persistenceStore:ConfigStore|undefined,persistenceUnsubscribe:(()=>void)|undefined
let persistenceGates:Array<ReturnType<typeof deferred<void>>> = []
function tabEvent(name:string,...args:any[]){for(const listener of tabEvents[name])listener(...args)}
function runtimeEvent(message:unknown,sender:unknown){for(const listener of runtimeEvents)listener(message,sender)}
function deferred<T=unknown>() {let resolve!: (value:T)=>void,reject!: (error:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject}}
const rawSetTimeout = globalThis.setTimeout;
const nativeSetTimeout = rawSetTimeout;
async function settle(){await runtime.nextTick();await Promise.resolve();await runtime.nextTick()}
async function drain(){
  for(let i=0;i<10;i++)await settle();
  if(state?.pageDiagnostic&&!state.thunderbirdPageNotice&&!state.safariSiteAccessPromptVisible&&!document.querySelector('.fluentread-diagnostic')){
    for(let i=0;i<200&&state?.pageDiagnostic&&!document.querySelector('.fluentread-diagnostic');i++){await new Promise<void>(resolve=>rawSetTimeout(resolve,2));await settle()}
  }
}
async function waitForAsyncSelector(selector:string){for(let i=0;i<100;i++){await drain();if(document.querySelector(selector))return;await new Promise(resolve=>rawSetTimeout(resolve,2))}throw new Error(`异步组件未挂载：${selector}`)}
function expectCollapsedDiagnostic(){
  expect(document.querySelector('[data-diagnostic-details-toggle]')?.getAttribute('aria-expanded')).toBe('false')
  const notice=document.querySelector('.fluentread-diagnostic')!;expect(notice.querySelectorAll('button')).toHaveLength(1);expect(notice.querySelector('[data-diagnostic-details-toggle]')!.getAttribute('aria-haspopup')).toBe('dialog')
  for(const selector of ['[data-diagnostic-details]','.diagnostic-actions','.diagnostic-report','[data-diagnostic-primary]','[data-diagnostic-preview]','[data-diagnostic-dismiss]'])expect(notice.querySelector(selector)).toBeNull()
}
async function openDiagnosticDetails(){
  await waitForAsyncSelector('.fluentread-diagnostic')
  expectCollapsedDiagnostic();await eventOf(document.querySelector('[data-diagnostic-details-toggle]')!)();await drain()
  expect(document.querySelector('[data-diagnostic-details-toggle]')!.getAttribute('aria-expanded')).toBe('true');expect(document.querySelector('[data-diagnostic-details]')).not.toBeNull()
}
async function openFeature(name:string){eventOf(document.querySelector(`[data-popup-quick-feature="${name}"]`)!)();for(let i=0;i<1000;i++){await drain();if(document.querySelector('.drawer-header > button')&&document.querySelector('.drawer-content'))return;await new Promise(resolve=>nativeSetTimeout(resolve,2))}throw new Error('实际抽屉端口未挂载')}
function eventOf(el:Element,name='onClick'){const fn=events.get(el)?.[name];expect(fn,name).toBeTypeOf('function');return fn}
function button(name:string){return document.querySelector(`[data-testid="${name}"]`)!}
function commands(){return send.mock.calls.filter(call=>call[1].type==='contextMenuTranslate')}
beforeEach(async()=>{
  permissionEvents=new Set();locale=runtime.ref('zh-CN');bundleRevision=runtime.ref(0);localized=false;englishLoaded=false;
  vi.clearAllMocks();executeServicePicker=false;for(const mock of [getTab,getSourceTab,send,createTab,openOptions,runtimeSend,patches,handoff,reloadTab,readAccess,requestAccess,hasOriginAccess,requestOriginAccess,applyInterfaceSkinMock,applyInterfaceReducedMotionMock,persistPopupStartupAppearanceMock])mock.mockReset();isAllowedFileSchemeAccess.mockReset().mockResolvedValue(true);resolveRuntimeInterfaceSkinMock.mockReset().mockImplementation((skin:unknown)=>skin||'default');events=new Map();runtimeEvents=new Set();tabEvents={onUpdated:new Set(),onActivated:new Set(),onRemoved:new Set()};const parsed=parseHTML('<html><body><div id="app"></div></body></html>');win=parsed.window;document=win.document;focused=document.body
  vi.stubGlobal('location',{search:''})
  Object.defineProperty(document,'activeElement',{configurable:true,get:()=>focused});win.close=close;win.matchMedia=()=>fixture.darkMode
  viewport=Object.assign(document.createElement('div'),{width:320,height:600,offsetLeft:0,offsetTop:0});win.visualViewport=viewport;win.innerWidth=320;win.innerHeight=600;viewportFrames=new Map();let frame=0
  win.requestAnimationFrame=vi.fn((callback:FrameRequestCallback)=>{viewportFrames.set(++frame,callback);return frame});win.cancelAnimationFrame=vi.fn((id:number)=>viewportFrames.delete(id))
  for(const [key,value]of Object.entries({document,window:win,HTMLElement:win.HTMLElement,Event:win.Event,Node:win.Node,navigator:{languages:['zh-CN'],onLine:true}}))vi.stubGlobal(key,value)
  config=new Config();config.uiLanguageSetupCompleted=true;config.on=true;config.service='google';config.alwaysTranslateDomains=[];config.disabledExtensionDomains=[];vmRevision=1
  const projectFixtureVm=(value:Config=config)=>projectPopupViewModel(value,vmRevision,'0.0.35')
  subscribe=(value:Config)=>{vmRevision+=1;vmSubscribe?.(projectFixtureVm(value))}
  getTab.mockResolvedValue([{id:7,windowId:3,url:'https://example.com/a'}]);send.mockImplementation(async(_id,message)=>message.type==='getFullPageTranslationState'?{isTranslated:false,documentToken:'popup-fixture-document'}:{status:'success',isTranslated:message.action==='fullPage',documentToken:'popup-fixture-document'});createTab.mockResolvedValue({id:8});openOptions.mockResolvedValue(undefined);runtimeSend.mockResolvedValue({success:true})
  getSourceTab.mockResolvedValue({id:7,windowId:3,url:'https://example.com/a'})
  fixture={capabilities:runtime.reactive({browser:'chrome',areaTranslation:true,imageTranslation:true}),ready:Promise.resolve(),darkMode:{matches:false,onchange:null}}
  openSidepanel.mockReset().mockResolvedValue(undefined)
  vi.doUnmock('@/src/features/self-help/ui/DiagnosticNotice.vue')
  vi.doUnmock('@/src/ui/components/PopupBrandIcon.vue')
  vi.resetModules()
  vi.doMock('webextension-polyfill',()=>({default:{i18n:{getUILanguage:()=>fixture.browserLocale?.()},tabs:{query:getTab,get:getSourceTab,sendMessage:send,create:createTab,reload:reloadTab,
    ...Object.fromEntries(Object.entries(tabEvents).map(([name,set])=>[name,{addListener:(fn:any)=>set.add(fn),removeListener:(fn:any)=>set.delete(fn)}]))},
    extension:{isAllowedFileSchemeAccess:()=>isAllowedFileSchemeAccess()},
    runtime:{id:'fixture-extension',onMessage:{addListener:(fn:any)=>runtimeEvents.add(fn),removeListener:(fn:any)=>runtimeEvents.delete(fn)},getManifest:()=>({version:'0.0.35'}),getURL:(path:string)=>'extension://'+path,sendMessage:runtimeSend,openOptionsPage:openOptions}}}))
  vi.doMock('@/src/services/config/store',()=>({config,configReady:fixture.ready,subscribeConfig:(_fn:typeof subscribe)=>()=>{},requestConfigPatch:async(value:unknown)=>patches(value),handoffPendingConfigPatches:(...args:unknown[])=>Promise.resolve(handoff(...args))}))
  vi.doMock('@/src/app/popup/popupVmClient',()=>({
    getPopupVm:()=>projectFixtureVm(),
    ensurePopupVmReady:async()=>{await fixture.ready;return projectFixtureVm()},
    refreshPopupVmFromBootstrap:async()=>null,
    getPopupVmHydrationStatus:()=>'ready',
    subscribePopupVm:(fn:typeof vmSubscribe)=>{vmSubscribe=fn;return()=>{}},
    requestPopupPatch:async(value:unknown)=>patches(value),
    handoffPendingPopupPatches:(...args:unknown[])=>Promise.resolve(handoff(...args)),
  }))
  vi.doMock('@/src/platform/storage/configStorageRuntime',()=>({get configStorage(){return persistencePort}}))
  vi.doMock('@/src/platform/storage/credentialContext',()=>({isTrustedCredentialStorageContext:()=>true}))
  vi.doMock('@/src/ui/i18n',()=>({useUiI18n:()=>({language:locale,bundleRevision,t:permissionText,translateLegacy:(text:string)=>text})}))
  vi.doMock('@/src/ui/interfaceAppearance',()=>({applyInterfaceFont(){},applyInterfaceSkin:applyInterfaceSkinMock,applyInterfaceReducedMotion:applyInterfaceReducedMotionMock,persistPopupStartupAppearance:persistPopupStartupAppearanceMock,resolveRuntimeInterfaceSkin:resolveRuntimeInterfaceSkinMock}))
  vi.doMock('@/src/platform/browser/freeProviderPermissions',()=>({readFreePoolAccess:readAccess,requestFreeProviderAccess:requestAccess,subscribeFreeProviderAccessChanges:(fn:any)=>{permissionEvents.add(fn);return()=>permissionEvents.delete(fn)}}))
  vi.doMock('@/src/platform/browser/safariSitePermissions',async importOriginal=>{
    const actual=await importOriginal<typeof import('@/src/platform/browser/safariSitePermissions')>()
    return {...actual,hasSafariOriginAccess:hasOriginAccess,requestSafariOriginAccess:requestOriginAccess}
  })
  vi.doMock('@/src/platform/browser/capabilities',()=>({browserCapabilities:fixture.capabilities}))
  vi.doMock('@/src/platform/browser/translationSidepanel',()=>({canOpenTranslationSidepanel:()=>fixture.capabilities.sidepanel===true,openTranslationSidepanel:openSidepanel}))
  vi.doMock('@element-plus/icons-vue',()=>({Coffee:{render:()=>null},Setting:{render:()=>null}}))
  // 动画和 Element Plus 定位属于展示端口；真实业务 SFC 由正常 Vite 模块加载并保留源码映射。
  vi.doMock('@/src/ui/components/UiTooltip.vue',()=>({__esModule:true,default:{inheritAttrs:false,setup:(_:unknown,{slots,expose}:any)=>{expose({onClose(){},hide(){}});return()=>slots.default?.()}}}))
  vi.doMock('@/src/app/popup/PopupDrawer',()=>({__esModule:true,default:{setup:(_:unknown,{attrs,slots}:any)=>()=>attrs.modelValue||attrs['model-value']?runtime.h(runtime.Teleport,{to:'body'},runtime.h('div',{class:'popup-drawer-modal'},runtime.h('div',{...attrs,class:['drawer-port',attrs.class]},runtime.h('div',{class:'el-drawer__body'},slots.default?.())))):null}}))
  vi.doMock('@/src/app/popup/PopupServices.vue',async()=>({__esModule:true,default:executeServicePicker?(await vi.importActual<typeof import('@/src/app/popup/PopupServices.vue')>('@/src/app/popup/PopupServices.vue')).default:displayPort}))
  vi.doMock('@/src/app/popup/PopupLanguageSelect.vue',()=>({__esModule:true,default:displayPort}))
  vi.doMock('@/src/ui/components/ServiceIcon.vue',()=>({__esModule:true,default:displayPort}))
  vi.doMock('@/src/ui/components/UiLanguageOnboarding.vue',()=>({__esModule:true,default:displayPort}))
})
afterEach(async()=>{app?.unmount();app=undefined as unknown as import('vue').App;await settle();persistenceUnsubscribe?.();for(const gate of persistenceGates)gate.resolve();persistenceGates=[];if(persistenceStore){await persistenceStore.waitForConfigPersistenceQueue();await persistenceStore.flushConfigHistory()}persistenceUnsubscribe=undefined;persistenceStore=undefined;vi.useRealTimers();vi.unstubAllGlobals()})
async function attachPersistence(gates:Array<ReturnType<typeof deferred<void>>> = []) {
  persistenceGates=gates
  const initial=normalizeConfig(state.config),records=new Map<string,unknown>([['local:config',{...sanitizeConfigCredentials(initial),__fluentConfigRevision:10}],['local:credentials',extractConfigCredentials(initial)]])
  const port:ConfigStoragePort={writeOwner:false,getItem:async<T>(key:string)=>(records.get(key)??null) as T|null,setItem:async<T>(key:string,value:T)=>{records.set(key,structuredClone(value))},removeItem:async(key:string)=>{records.delete(key)},watch:()=>()=>{}}
  persistencePort=port
  persistenceStore=await vi.importActual<ConfigStore>('@/src/services/config/store');await persistenceStore.configReady
  const messages:ConfigWireMessage[]=[],batches:ConfigBatchWireMessage[]=[],applied=new Set<number>();let revision=10
  const commit=(message:Pick<ConfigWireMessage,'sequence'|'config'>|ConfigBatchWireMessage['patches'][number])=>{
    if(applied.has(message.sequence))return
    applied.add(message.sequence);revision+=1
    records.set('local:config',{...records.get('local:config') as Record<string,unknown>,...message.config,__fluentConfigRevision:revision})
  }
  const sender:ConfigSender=vi.fn(async message=>{
    const index=messages.length;messages.push(structuredClone(message));await gates[index]?.promise
    commit(message);return {success:true,revision}
  })
  const batchSender:ConfigBatchSender=vi.fn(async message=>{
    batches.push(structuredClone(message));for(const patch of message.patches)commit(patch)
    return {success:true,revision}
  })
  patches.mockImplementation(value=>persistenceStore!.requestConfigPatch(value,sender));handoff.mockImplementation(()=>persistenceStore!.handoffPendingConfigPatches(sender,batchSender));persistenceUnsubscribe=persistenceStore.subscribeConfig(value=>subscribe(value))
  return {records,messages,batches,sender,batchSender,store:persistenceStore}
}
async function mount(){
  const component=(await import('@/src/app/popup/PopupApp.vue')).default;shown=runtime.ref(true)
  const renderer=runtime.createRenderer({patchProp(el:any,key:string,previous:any,next:any){const handlers=events.get(el)||{};events.set(el,handlers);if(/^on[A-Z]/u.test(key)){handlers[key]=next;const name=key.slice(2).toLowerCase();if(previous)el.removeEventListener(name,previous);if(next)el.addEventListener(name,next);return}if(key==='class'){el.className=next??'';return}if(next===undefined||next===null||(next===false&&!/^(?:aria-|data-)/u.test(key)))el.removeAttribute(key);else el.setAttribute(key,String(next))},
    insert:(child:any,parent:any,anchor:any=null)=>parent.insertBefore(child,anchor),remove:(child:any)=>child.parentNode?.removeChild(child),createElement:tag=>{const el=document.createElement(tag) as any;el.focus=()=>{noticeFocus();focused=el};
      // Linkedom has no layout: model an in-view 24px status anchor inside the real 560px Popup shell.
      el.getBoundingClientRect=()=>el.classList.contains('popup-shell')?{top:0,bottom:560,left:0,right:320,width:320,height:560}:{top:230,bottom:254,left:272,right:296,width:24,height:24};return el},createText:text=>document.createTextNode(text),createComment:text=>document.createComment(text),setText:(node:any,text)=>{node.nodeValue=text},setElementText:(el:any,text)=>{el.textContent=text},parentNode:(node:any)=>node.parentNode,nextSibling:(node:any)=>node.nextSibling,querySelector:selector=>document.querySelector(selector),setScopeId:()=>{},cloneNode:(node:any)=>node.cloneNode(true),insertStaticContent:(html,parent:any,anchor:any)=>{const template=document.createElement('template');template.innerHTML=html;const first=template.content.firstChild!,last=template.content.lastChild!;parent.insertBefore(template.content,anchor);return[first,last]}})
  // 保留真实模板事件；Transition 的 CSS 动画为展示端口，生产截图验证真实动画。
  app=renderer.createApp({setup:()=>()=>runtime.h(runtime.KeepAlive,null,{default:()=>shown.value?runtime.h(component,{ref:(vm:any)=>{if(vm)state=vm.$.setupState}}):runtime.h({render:()=>null},{key:'other'})})});app.config.warnHandler=()=>{};app.mount(document.getElementById('app')!);await drain()
}
async function focusedServiceSearchAtCompact(scrollTop = 22, naturalTop = 92) {
  executeServicePicker=true;await mount();eventOf(document.querySelector('.provider-summary')!)()
  for(const deadline=Date.now()+2000;Date.now()<deadline&&!document.querySelector('[data-feature-service="default"]');){await drain();await new Promise(resolve=>setTimeout(resolve,2))}
  const assignment=document.querySelector<HTMLElement>('[data-feature-service="default"]')!;assignment.focus();eventOf(assignment)();await drain()
  const input=document.querySelector<HTMLInputElement>('input[type="search"]')!;input.value='micro';eventOf(input,'onInput')({target:input});await drain()
  Object.assign(viewport,{height:80});viewport.dispatchEvent(new win.Event('resize'));flushViewport();await drain()
  const border=input.closest<HTMLElement>('.service-picker-search')!,heading=document.querySelector<HTMLElement>('.service-picker-heading')!
  const scroller=input.closest<HTMLElement>('.el-drawer__body')!;let offset=scrollTop
  // 布局端口复现生产：body top16、heading bottom72、search top70、真实scrollTop22；setter保留浏览器0边界。
  Object.defineProperties(scroller,{clientTop:{configurable:true,value:0},clientHeight:{configurable:true,value:229},
    scrollTop:{configurable:true,get:()=>offset,set:(value:number)=>{offset=Math.max(0,value)}}})
  const rect=(top:number,bottom:number)=>({top,bottom,left:20,right:284,x:20,y:top,width:264,height:bottom-top,toJSON(){return this}}) as DOMRect
  scroller.getBoundingClientRect=()=>rect(16,245);heading.getBoundingClientRect=()=>{const top=Math.max(16,naturalTop-56-offset);return rect(top,top+56)}
  // naturalTop默认92对应生产真实滚动22px后的top70，非正常flow无间距的假设。
  border.getBoundingClientRect=()=>rect(naturalTop-offset,naturalTop+48-offset)
  return {input,border,heading,scroller,focusCalls:noticeFocus.mock.calls.length}
}
function growServiceViewport(height=263){Object.assign(viewport,{height});viewport.dispatchEvent(new win.Event('resize'));flushViewport()}
describe('实际 Popup 缓存模板与页面操作',()=>{
  it.each(['tab','window'] as const)('点击侧边栏入口传递 %s 范围和当前目标，等待期间去重，成功后关闭弹窗',async scope=>{
    config.translationSidepanelScope=scope
    fixture.capabilities.sidepanel=true;await mount();const pending=deferred<void>();openSidepanel.mockReturnValueOnce(pending.promise)
    const entry=button('sidebar-translation');expect(entry.closest('.header-actions')).not.toBeNull();expect(entry.closest('.hero-card')).toBeNull()
    const donation=document.querySelector('.donation-button')!;expect(entry.nextElementSibling).toBe(donation);expect(donation.nextElementSibling).toBe(document.querySelector('.settings-button'))
    expect(donation.textContent?.trim()).toBe('popup.sponsorLabel');expect(donation.getAttribute('aria-label')).toBe('popup.donationTitle')
    expect(entry.getAttribute('aria-label')).toBe('sidepanel.title');expect(entry.textContent?.trim()).toBe('');eventOf(entry)();expect(openSidepanel).toHaveBeenCalledWith({scope,tabId:7,windowId:3},expect.any(Function))
    eventOf(entry)();expect(openSidepanel).toHaveBeenCalledOnce();expect(close).not.toHaveBeenCalled()
    pending.resolve();await drain();expect(close).toHaveBeenCalledOnce()
  })
  it('侧边栏原生调用失败保留重试入口，关闭后的旧点击与迟到失败不再反馈',async()=>{
    fixture.capabilities.sidepanel=true;await mount();openSidepanel.mockRejectedValueOnce(new Error('gesture failed'))
    await eventOf(button('sidebar-translation'))();await drain();expect(close).not.toHaveBeenCalled();expect(document.querySelector('.notice')).toBeNull();expect(button('sidebar-translation').hasAttribute('disabled')).toBe(false)
    const pending=deferred<void>();openSidepanel.mockReturnValueOnce(pending.promise);const old=eventOf(button('sidebar-translation'));old();shown.value=false;await drain()
    const calls=openSidepanel.mock.calls.length;old();expect(openSidepanel).toHaveBeenCalledTimes(calls);pending.reject(new Error('late failure'));await drain();expect(close).not.toHaveBeenCalled()
  })
  it('网站仅译文优先展示且禁用全局快捷切换，外部移除与换站后重新沿用全局模式',async()=>{
    config.service='bing';config.translationOnlyDomains=['example.com'];await mount();const mode=()=>document.querySelector('[data-testid="popup-display-mode"]')!;
    expect(mode().getAttribute('data-display-mode')).toBe('translation-only');expect(mode().hasAttribute('disabled')).toBe(true);
    expect(mode().getAttribute('aria-description')).toContain('网站偏好');eventOf(mode())();expect(state.config.display).toBe(1);
    state.config.translationOnlyDomains=[];await drain();expect(mode().getAttribute('data-display-mode')).toBe('bilingual');expect(mode().hasAttribute('disabled')).toBe(false);
    const old=eventOf(mode());state.config.translationOnlyDomains=['example.com'];await drain();old();expect(state.config.display).toBe(1);
    getTab.mockResolvedValue([{id:8,windowId:3,url:'https://another.test/a'}]);tabEvent('onActivated',{tabId:8,windowId:3});await drain();
    expect(mode().getAttribute('data-display-mode')).toBe('bilingual');expect(mode().hasAttribute('disabled')).toBe(false);
  })
  it('源与目标语言控件只保存对应字段，抽屉遮罩关闭释放所属视口订阅',async()=>{
    await mount();patches.mockClear();const initialTarget=state.config.to
    eventOf(document.querySelector('[aria-label="源语言"]')!,'onUpdate:modelValue')('en');await drain();expect(state.config.from).toBe('en');expect(state.config.to).toBe(initialTarget);expect(patches).toHaveBeenLastCalledWith(expect.objectContaining({from:'en',to:initialTarget}))
    eventOf(document.querySelector('[aria-label="目标语言"]')!,'onUpdate:modelValue')('ja');await drain();expect(state.config.to).toBe('ja');expect(state.config.from).toBe('en');expect(patches).toHaveBeenLastCalledWith(expect.objectContaining({from:'en',to:'ja'}));expect(commands()).toHaveLength(0)
    await openFeature('selection');const overlay=document.querySelector('.popup-drawer-modal')!;expect(overlay.hasAttribute('data-fluent-read-popup-viewport')).toBe(true)
    eventOf(document.querySelector('.drawer-port')!,'onUpdate:modelValue')(false);await drain();expect(state.drawerVisible).toBe(false);expect(document.querySelector('.popup-drawer-modal')).toBeNull();expect(overlay.hasAttribute('data-fluent-read-popup-viewport')).toBe(false)
  })
  it.each([
    {name:'扩展语言优先',locale:()=> 'ja-JP',navigator:{languages:['en-US']},expected:'ja-JP'},
    {name:'扩展空白回退首个有效系统语言',locale:()=> '  ',navigator:{languages:['','fr-FR'],language:'en-US'},expected:'fr-FR'},
    {name:'扩展异常回退系统语言',locale:()=>{throw Error('locale unavailable')},navigator:{languages:['ru-RU']},expected:'ru-RU'},
    {name:'无效扩展值回退单个系统语言',locale:()=>42,navigator:{languages:[],language:'es-ES'},expected:'es-ES'},
    {name:'无语言信息回退中文',locale:()=>undefined,navigator:{languages:[]},expected:'zh-CN'},
  ])('首次引导$name，确认前不查询来源且确认只进入当前页',async row=>{
    config.uiLanguageSetupCompleted=false;fixture.browserLocale=row.locale;vi.stubGlobal('navigator',row.navigator)
    await mount();expect(state.showLanguageOnboarding).toBe(true);expect(state.onboardingLanguage).toBe(row.expected);expect(getTab).not.toHaveBeenCalled();expect(send).not.toHaveBeenCalled()
    const child=await vi.waitFor(async()=>{await drain();const found=[...events.values()].find(value=>value.onConfirmed);expect(found?.onConfirmed).toBeTypeOf('function');return found!},{timeout:5_000,interval:5});child.onConfirmed('en-US');await drain()
    expect(state.showLanguageOnboarding).toBe(false);expect(state.onboardingLanguage).toBe('en-US');expect(getTab).toHaveBeenCalledTimes(1);expect(send).toHaveBeenCalledTimes(1);expect(send).toHaveBeenCalledWith(7,{type:'getFullPageTranslationState'},{frameId:0})
  })
  it('配置水合失败保留初始草稿，编辑不保存且卸载释放媒体监听',async()=>{
    const gate=deferred<void>();fixture.ready=gate.promise;const warn=vi.spyOn(console,'warn').mockImplementation(()=>{})
    try{await mount();gate.reject(Error('configuration unavailable'));await drain();state.config.to='en';await drain();expect(patches).not.toHaveBeenCalled();expect(warn).toHaveBeenCalledWith('[FluentRead] 无法读取 popup 配置',expect.any(Error));app.unmount();expect(fixture.darkMode.onchange).toBeNull()}finally{warn.mockRestore()}
  })
  it('普通草稿保存失败可再次保存，主题媒体变化仅影响auto主题',async()=>{
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{})
    try{await mount();patches.mockRejectedValueOnce(Error('save unavailable'));state.config.to='en';await drain();expect(warn).toHaveBeenCalledWith('[FluentRead] 保存 popup 设置失败',expect.any(Error));state.config.to='ja';await drain();expect(patches).toHaveBeenLastCalledWith(expect.objectContaining({to:'ja'}))
      state.config.theme='auto';await drain();fixture.darkMode.matches=true;fixture.darkMode.onchange!();expect(document.documentElement.classList.contains('dark')).toBe(true)
      state.config.theme='light';await drain();fixture.darkMode.onchange!();expect(document.documentElement.classList.contains('dark')).toBe(false)
    }finally{warn.mockRestore()}
  })
  it('图片开关提交偏好，能力变化撤销旧点击并保留已有设置',async()=>{
    await mount();await openFeature('image');const before=state.config.disableImageTranslator;const old=eventOf(document.querySelector('[aria-label="启用或关闭图片翻译"]')!)
    old();await drain();expect(state.config.disableImageTranslator).toBe(!before);expect(patches).toHaveBeenLastCalledWith(expect.objectContaining({disableImageTranslator:!before}))
    fixture.capabilities.imageTranslation=false;await drain();old();expect(state.config.disableImageTranslator).toBe(!before);expect(document.querySelector('[aria-label="启用或关闭图片翻译"]')).toBeNull();expect(document.querySelector('.image-methods')?.textContent).toContain('当前浏览器暂不支持图片翻译')
  })
  it('独立悬浮方案展示本身模型及默认服务，关闭默认开关不隐藏独立方案',async()=>{
    config.quickTranslationProfiles=[{id:'machine',enabled:true,action:'hover',hotkey:'Alt+J',service:'microsoft',model:'',targetLanguage:'',displayMode:'inherit',fullPageMode:'inherit'},
      {id:'ai',enabled:true,action:'hover',hotkey:'Alt+U',service:'openai',model:'custom-model',targetLanguage:'',displayMode:'inherit',fullPageMode:'inherit'},
      {id:'default',enabled:true,action:'hover',hotkey:'Alt+L',service:'',model:'',targetLanguage:'',displayMode:'inherit',fullPageMode:'inherit'}]
    await mount();await openFeature('hover');const preview=document.querySelector('[data-testid="popup-quick-hover-profiles"]')!
    expect(preview.textContent).toContain('微软');expect(preview.textContent).toContain('custom-model');expect(preview.textContent).toContain('谷歌');expect(preview.querySelectorAll('kbd')).toHaveLength(3)
    eventOf(button('hover-enable'))();await drain();expect(state.config.hotkey).toBe('none');expect(preview.isConnected).toBe(true);expect(state.config.quickTranslationProfiles).toHaveLength(3)
  })
  it('悬停开关关闭并重开后恢复预设、手势与自定义快捷键，不改变额外方案',async()=>{
    await mount()
    for(const hotkey of ['Control','Alt','Shift','Escape','`','DoubleClick','LongPress','MiddleClick','TwoFinger','ThreeFinger','FourFinger','DoubleClickScree','TripleClickScree','custom']){
      state.config=normalizeConfig({...state.config,hotkey,customHotkey:'Alt+J'})
      const extra=state.config.quickTranslationProfiles
      state.toggleDefaultHoverShortcut();expect(state.config.hotkey).toBe('none')
      state.config=normalizeConfig(JSON.parse(JSON.stringify(state.config)));expect(state.config.hoverShortcutBeforeDisable).toBe(hotkey)
      state.toggleDefaultHoverShortcut();expect(state.config.hotkey).toBe(hotkey);expect(state.config.customHotkey).toBe('Alt+J');expect(state.config.quickTranslationProfiles).toEqual(extra)
    }
  })
  it('旧版关闭状态和损坏恢复字段安全迁移；空自定义键回退，冲突时不覆盖独立方案',async()=>{
    expect(normalizeConfig({hotkey:'none'}).hotkey).toBe('none');expect(normalizeConfig({hotkey:'none',hoverShortcutBeforeDisable:'Computer'}).hoverShortcutBeforeDisable).toBe('Control')
    await mount();state.config=normalizeConfig({...state.config,hotkey:'none',hoverShortcutBeforeDisable:'custom',customHotkey:''})
    state.toggleDefaultHoverShortcut();expect(state.config.hotkey).toBe('Control')
    state.config.hotkey='none';state.config.customHotkey='Alt+J';state.config.hoverShortcutBeforeDisable='custom';state.config.quickTranslationProfiles=[{id:'occupied',enabled:true,action:'hover',hotkey:'Alt+J',service:'',model:'',targetLanguage:'',displayMode:'inherit',fullPageMode:'inherit'}]
    state.toggleDefaultHoverShortcut();expect(state.config.hotkey).toBe('none');expect(state.notice).toBe('quickTranslation.conflictProfilePopup');expect(state.noticeType).toBe('error')
    expect(state.config.quickTranslationProfiles[0].id).toBe('occupied')
  })
  it('划词开关恢复关闭前的译文显示偏好且保留触发、卡片与收藏设置',async()=>{
    await mount();state.config=normalizeConfig({...state.config,selectionTranslatorMode:'translation-only',selectionTranslatorTrigger:'contextMenu',selectionTranslatorPresentation:'card',vocabularyBookEnabled:true})
    state.toggleSelectionTranslation();expect(state.config.selectionTranslatorMode).toBe('disabled');expect(state.config.disableSelectionTranslator).toBe(true)
    state.config=normalizeConfig(JSON.parse(JSON.stringify(state.config)));state.toggleSelectionTranslation()
    expect(state.config.selectionTranslatorMode).toBe('translation-only');expect(state.config.disableSelectionTranslator).toBe(false);expect(state.config.selectionTranslatorTrigger).toBe('contextMenu');expect(state.config.selectionTranslatorPresentation).toBe('card');expect(state.config.vocabularyBookEnabled).toBe(true)
    state.setSelectionMode('bilingual');state.toggleSelectionTranslation();state.toggleSelectionTranslation();expect(state.config.selectionTranslatorMode).toBe('bilingual')
    expect(normalizeConfig({selectionTranslatorMode:'disabled'}).selectionTranslatorModeBeforeDisable).toBe('bilingual');expect(normalizeConfig({selectionTranslatorMode:'disabled',selectionTranslatorModeBeforeDisable:'invalid' as never}).selectionTranslatorModeBeforeDisable).toBe('bilingual')
  })
  it('搜索恢复到普通高度仅回退所属抽屉2px，让完整border离开动态吸顶标题',async()=>{
    const f=await focusedServiceSearchAtCompact();const picker=document.querySelector('[data-service-picker]')
    const hostScroll=vi.fn();win.scrollTo=hostScroll
    expect(f.scroller.scrollTop).toBe(22);expect(f.border.getBoundingClientRect().top).toBeLessThan(f.heading.getBoundingClientRect().bottom)
    growServiceViewport();await drain()
    expect(f.scroller.scrollTop).toBe(20);expect(f.border.getBoundingClientRect().top).toBe(72);expect(f.heading.getBoundingClientRect().bottom).toBe(72)
    growServiceViewport(300);await drain();expect(f.scroller.scrollTop).toBe(20)
    expect(document.querySelector('input[type="search"]')).toBe(f.input);expect(document.querySelector('[data-service-picker]')).toBe(picker)
    expect(f.input.value).toBe('micro');expect(document.activeElement).toBe(f.input);expect(noticeFocus).toHaveBeenCalledTimes(f.focusCalls);expect(hostScroll).not.toHaveBeenCalled()
  })
  it('仅剩2px可回退时按真实容器clamp到0，至少保留完整搜索border且不滚宿主',async()=>{
    const f=await focusedServiceSearchAtCompact(2,72);growServiceViewport();await drain()
    expect(f.scroller.scrollTop).toBe(0);expect(f.border.getBoundingClientRect().top).toBe(f.heading.getBoundingClientRect().bottom)
    // border与header紧邻，focus ring不作为可通过滚动分离的边界。
    expect(f.border.getBoundingClientRect().top-2).toBeLessThan(f.heading.getBoundingClientRect().bottom)
    expect(f.input.value).toBe('micro');expect(document.activeElement).toBe(f.input);expect(noticeFocus).toHaveBeenCalledTimes(f.focusCalls)
  })
  it('视口同高或缩小时不重置滚动，普通高度扩大也只在搜索确被标题遮住时修正',async()=>{
    const f=await focusedServiceSearchAtCompact();growServiceViewport(80);await drain();expect(f.scroller.scrollTop).toBe(22)
    growServiceViewport(58);await drain();expect(f.scroller.scrollTop).toBe(22)
    f.border.getBoundingClientRect=()=>({top:100,bottom:148,left:20,right:284,width:264,height:48}) as DOMRect
    growServiceViewport();await drain();expect(f.scroller.scrollTop).toBe(22)
    f.border.getBoundingClientRect=()=>({top:92-f.scroller.scrollTop,bottom:140-f.scroller.scrollTop,left:20,right:284,width:264,height:48}) as DOMRect
    growServiceViewport(300);await drain();expect(f.scroller.scrollTop).toBe(20);expect(noticeFocus).toHaveBeenCalledTimes(f.focusCalls)
  })
  it('键盘恢复后的异步修正不能抢回用户已移走的焦点或重置未聚焦长列表',async()=>{
    const f=await focusedServiceSearchAtCompact(),outside=document.createElement('button');document.body.appendChild(outside)
    // 非 renderer 创建的节点也接入既有焦点端口，Linkedom 的原生 focus 本身不更新 activeElement。
    outside.focus=()=>{focused=outside}
    growServiceViewport();outside.focus();await drain();expect(f.scroller.scrollTop).toBe(22);expect(document.activeElement).toBe(outside)
    growServiceViewport(300);await drain();expect(f.scroller.scrollTop).toBe(22);expect(document.activeElement).toBe(outside)
  })
  it.each(['close','back','config','unmount'] as const)('%s使已排队的恢复修正失效，不触碰旧搜索滚动',async reason=>{
    const f=await focusedServiceSearchAtCompact();growServiceViewport()
    if(reason==='close')eventOf(document.querySelector('.service-panel-close')!)()
    else if(reason==='back')eventOf(document.querySelector('.service-picker-back')!)()
    else if(reason==='config')state.config={...state.config,service:'microsoft'}
    else app.unmount()
    // Back 自己的合法视图转场会重置到0；先记下转场完成的所属滚动值，再确保迟到恢复不追加位移。
    const afterAction=f.scroller.scrollTop;await drain();expect(f.scroller.scrollTop).toBe(afterAction)
  })

  it('Aa 通过真实共享配置保存全局字体偏好，稳定 aria 与字形同步且不发送页面字体消息',async()=>{
    localized=true;await mount();const {messages,records}=await attachPersistence();
    const entry=()=>button('page-font-entry');expect(entry().getAttribute('aria-pressed')).toBe('false');
    expect(entry().getAttribute('data-font-state')).toBe('host');expect(entry().getAttribute('aria-label')).toBe('使用浏览器默认字体');
    const old=eventOf(entry());await old();await drain();
    expect(entry().getAttribute('aria-pressed')).toBe('true');expect(entry().classList.contains('is-browser-default')).toBe(true);
    expect(entry().getAttribute('aria-label')).toBe('使用浏览器默认字体');expect(entry().querySelector('svg')?.getAttribute('data-font-style')).toBe('sans');
    expect(messages).toHaveLength(1);expect(messages[0].config).toEqual({browserDefaultTranslationFont:true});expect(records.get('local:config')).toMatchObject({browserDefaultTranslationFont:true});
    const saves=patches.mock.calls.length;old();await drain();expect(patches).toHaveBeenCalledTimes(saves);
    await eventOf(entry())();await drain();expect(entry().getAttribute('aria-pressed')).toBe('false');expect(entry().querySelector('svg')?.getAttribute('data-font-style')).toBe('serif');
    expect(messages).toHaveLength(2);expect(messages[1].config).toEqual({browserDefaultTranslationFont:false});expect(records.get('local:config')).toMatchObject({browserDefaultTranslationFont:false});
    expect(state.drawerVisible).toBe(false);expect(document.querySelector('.drawer-content')).toBeNull();expect(commands()).toHaveLength(0);
    expect(send.mock.calls.some(call=>['getPageTranslationFontState','setPageTranslationFont'].includes(call[1].type))).toBe(false);
  });
  it.each(['notice','font'] as const)('Aa 保存失败显示可读提示，使用 %s 重试并在真实后台保存后清除',async source=>{
    localized=true;await mount();const {sender,messages,records}=await attachPersistence();
    vi.mocked(sender).mockRejectedValueOnce(Error('synthetic background persistence failure')).mockRejectedValueOnce(Error('synthetic retry failure'));
    const entry=()=>button('page-font-entry');await eventOf(entry())();await drain();
    expect(entry().getAttribute('aria-pressed')).toBe('false');expect(entry().getAttribute('data-font-state')).toBe('error');
    expect(entry().hasAttribute('disabled')).toBe(false);
    expect(entry().getAttribute('aria-description')).toContain(zhCNMessages['popup.pageFont.changeError']);
    const notice=()=>button('page-font-error');const retry=()=>button('page-font-retry');
    expect(notice().querySelector('[role="alert"]')?.textContent).toContain(zhCNMessages['popup.pageFont.changeError']);
    expect(retry().textContent).toBe(zhCNMessages['popup.pageFont.retry']);
    expect(retry().getAttribute('aria-label')).toBe(zhCNMessages['popup.pageFont.retryAction']);
    await eventOf(source==='notice'?retry():entry())();await drain();
    expect(entry().getAttribute('aria-pressed')).toBe('false');expect(notice()).not.toBeNull();
    if(source==='notice')expect(document.activeElement).toBe(entry());
    await eventOf(source==='notice'?retry():entry())();await drain();
    expect(entry().getAttribute('aria-pressed')).toBe('true');expect(notice()).toBeNull();
    expect(messages).toHaveLength(1);expect(messages[0].config).toEqual({browserDefaultTranslationFont:true});expect(records.get('local:config')).toMatchObject({browserDefaultTranslationFont:true});
  });
  it('字体重试等待时保留临时焦点，不抢回用户主动移走的焦点',async()=>{
    localized=true;await mount();const gate=deferred<void>(),{sender}=await attachPersistence([gate]);
    vi.mocked(sender).mockRejectedValueOnce(Error('synthetic background persistence failure'));
    await eventOf(button('page-font-entry'))();await drain();
    const pending=eventOf(button('page-font-retry'))();await drain();
    expect(document.activeElement).toBe(document.querySelector('.translation-tools'));
    const outside=document.querySelector('.settings-button') as HTMLElement;outside.focus();gate.resolve();await pending;await drain();
    expect(document.activeElement).toBe(outside);expect(button('page-font-error')).toBeNull();
  });
  it('Aa 接受其他页面的全局配置同步，导航和重开不重置选择也不额外保存',async()=>{
    await mount();const {store,sender,messages}=await attachPersistence();const saves=patches.mock.calls.length;
    await store.requestConfigPatch({...store.config,browserDefaultTranslationFont:true},sender);await drain();
    const entry=()=>button('page-font-entry');expect(entry().getAttribute('aria-pressed')).toBe('true');expect(patches).toHaveBeenCalledTimes(saves);
    getTab.mockResolvedValue([{id:8,windowId:3,url:'https://example.net/b'}]);tabEvent('onActivated',{tabId:8,windowId:3});await drain();
    expect(entry().getAttribute('aria-pressed')).toBe('true');shown.value=false;await drain();shown.value=true;await drain();expect(entry().getAttribute('aria-pressed')).toBe('true');
    expect(messages).toHaveLength(1);expect(patches).toHaveBeenCalledTimes(saves);expect(send.mock.calls.some(call=>call[1].type==='setPageTranslationFont')).toBe(false);
  });
  it('Aa 保存等待期间导航不撤销全局写入，旧点击与忙碌期间的重复点击不重发',async()=>{
    await mount();const first=deferred<void>(),{messages,records}=await attachPersistence([first]);
    const entry=()=>button('page-font-entry'),old=eventOf(entry()),pending=old();await drain();
    expect(entry().hasAttribute('disabled')).toBe(true);expect(entry().getAttribute('aria-busy')).toBe('true');old();await drain();expect(messages).toHaveLength(1);
    getTab.mockResolvedValue([{id:8,windowId:3,url:'https://example.net/b'}]);tabEvent('onActivated',{tabId:8,windowId:3});await drain();
    expect(entry().getAttribute('aria-busy')).toBe('true');first.resolve();await pending;await drain();
    expect(records.get('local:config')).toMatchObject({browserDefaultTranslationFont:true});expect(entry().getAttribute('aria-pressed')).toBe('true');expect(entry().hasAttribute('disabled')).toBe(false);
  });
  it('其他抽屉和暂停后恢复会撤销 Aa 旧事件，恢复后新按钮仍可保存全局偏好',async()=>{
    await mount();const {messages,records}=await attachPersistence();const entry=()=>button('page-font-entry'),beforeDrawer=eventOf(entry());
    await openFeature('hover');beforeDrawer();await drain();expect(messages).toHaveLength(0);
    eventOf(document.querySelector('.drawer-header > button')!)();await drain();beforeDrawer();await drain();expect(messages).toHaveLength(0);
    const beforePause=eventOf(entry());state.config.on=false;state.config.on=true;await drain();beforePause();await drain();expect(messages).toHaveLength(0);
    await eventOf(entry())();await drain();expect(entry().getAttribute('aria-pressed')).toBe('true');expect(records.get('local:config')).toMatchObject({browserDefaultTranslationFont:true});
  });
  it.each(['pagehide','unmount'] as const)('Aa 点击后立即 %s 仍把全局偏好交给后台，重开采用持久值',async reason=>{
    await mount();const first=deferred<void>(),{messages,batches,records,store}=await attachPersistence([first]);
    eventOf(button('page-font-entry'))();expect(state.config.browserDefaultTranslationFont).toBe(true);
    if(reason==='pagehide')win.dispatchEvent(new win.Event('pagehide'));else app.unmount();
    expect(batches).toHaveLength(1);expect(batches[0].patches.map(patch=>patch.config)).toEqual([{browserDefaultTranslationFont:true}]);
    expect(records.get('local:config')).toMatchObject({browserDefaultTranslationFont:true});expect(state.pageFontState.busy).toBe(false);
    first.resolve();await store.waitForConfigPersistenceQueue();await drain();expect(messages).toHaveLength(1);
    if(reason==='pagehide'){win.dispatchEvent(new win.Event('pageshow'));await drain();}
    else {Object.assign(config,normalizeConfig(records.get('local:config')));await mount();}
    expect(button('page-font-entry').getAttribute('aria-pressed')).toBe('true');expect(button('page-font-entry').getAttribute('data-font-state')).toBe('browser-default');
  });
  it('Aa 保存捕获同 tick 其他草稿，等待期间的新字体选择胜出且旧 ACK 不反选',async()=>{
    await mount();const first=deferred<void>(),second=deferred<void>(),{messages,records,store}=await attachPersistence([first,second]);
    state.config.to='ja';const pending=eventOf(button('page-font-entry'))();await drain();
    expect(messages).toHaveLength(1);expect(messages[0].config).toMatchObject({to:'ja',browserDefaultTranslationFont:true});
    state.config.browserDefaultTranslationFont=false;await drain();first.resolve();await pending;await drain();
    expect(messages).toHaveLength(2);expect(messages[1].config).toEqual({browserDefaultTranslationFont:false});expect(button('page-font-entry').getAttribute('aria-pressed')).toBe('false');
    second.resolve();await store.waitForConfigPersistenceQueue();await drain();expect(records.get('local:config')).toMatchObject({to:'ja',browserDefaultTranslationFont:false});
    expect(button('page-font-entry').getAttribute('aria-pressed')).toBe('false');
  });
  it('Aa 初始选择直接采用已水合全局配置，不等待网页内容脚本',async()=>{
    config.browserDefaultTranslationFont=true;send.mockRejectedValue(Error('no page receiver'));await mount();
    const entry=button('page-font-entry');expect(entry.getAttribute('aria-pressed')).toBe('true');expect(entry.hasAttribute('disabled')).toBe(false);
    expect(send.mock.calls.some(call=>['getPageTranslationFontState','setPageTranslationFont'].includes(call[1].type))).toBe(false);
  });
  it.each(['pdf','thunderbird','unsupported'])('%s 页面不展示字体快捷入口，也不发送页内字体消息',async kind=>{
    if(kind==='thunderbird')fixture.capabilities.browser='thunderbird';
    else getTab.mockResolvedValue([{id:7,url:kind==='pdf'?'https://example.com/article.pdf':'chrome://settings'}]);
    await mount();expect(button('page-font-entry')).toBeNull();expect(send.mock.calls.some(call=>['getPageTranslationFontState','setPageTranslationFont'].includes(call[1].type))).toBe(false);
  });
  it('真实服务搜索在键盘 viewport 变化时保留输入，清除、返回与关闭仍属当前抽屉',async()=>{
    executeServicePicker=true;await mount();eventOf(document.querySelector('.provider-summary')!)()
    for(const deadline=Date.now()+2000;Date.now()<deadline&&!document.querySelector('[data-feature-service="default"]');){await drain();await new Promise(resolve=>setTimeout(resolve,2))}
    const assignment=document.querySelector<HTMLElement>('[data-feature-service="default"]')!;expect(assignment).not.toBeNull();assignment.focus();eventOf(assignment)();await drain()
    const input=document.querySelector<HTMLInputElement>('input[type="search"]')!;expect(input).not.toBeNull();input.value='micro';eventOf(input,'onInput')({target:input});await drain()
    expect(document.querySelector('[data-service-choice="microsoft"]')).not.toBeNull()
    Object.assign(viewport,{height:220,offsetTop:40});viewport.dispatchEvent(new win.Event('resize'));viewport.dispatchEvent(new win.Event('scroll'));flushViewport();await drain()
    expect(document.querySelector('input[type="search"]')).toBe(input);expect(input.value).toBe('micro')
    const overlay=document.querySelector<HTMLElement>('.popup-drawer-modal')!;expect(overlay.style.getPropertyValue('--fluent-read-drawer-height')).toBe('220px')
    const picker=document.querySelector('[data-service-picker]'),focusCalls=noticeFocus.mock.calls.length
    Object.assign(viewport,{width:592,height:80,offsetTop:0});viewport.dispatchEvent(new win.Event('resize'));flushViewport();await drain()
    expect(overlay.hasAttribute('data-fluent-read-popup-short')).toBe(true)
    expect(document.querySelector('[data-service-picker]')).toBe(picker);expect(document.querySelector('input[type="search"]')).toBe(input);expect(input.value).toBe('micro')
    expect(noticeFocus).toHaveBeenCalledTimes(focusCalls)
    Object.assign(viewport,{width:360,height:263});viewport.dispatchEvent(new win.Event('resize'));flushViewport();await drain()
    expect(overlay.hasAttribute('data-fluent-read-popup-short')).toBe(false);expect(input.value).toBe('micro');expect(noticeFocus).toHaveBeenCalledTimes(focusCalls)
    eventOf(document.querySelector('.service-picker-search button')!)();await drain();expect(input.value).toBe('');expect(focused).toBe(input)
    eventOf(document.querySelector('.service-picker-back')!)();await drain();expect(document.querySelector('[data-service-picker]')).toBeNull()
    const current=document.querySelector<HTMLElement>('[data-feature-service="default"]')!;current.focus();eventOf(current)();await drain()
    Object.assign(viewport,{height:80});viewport.dispatchEvent(new win.Event('resize'));flushViewport();expect(overlay.hasAttribute('data-fluent-read-popup-short')).toBe(true)
    eventOf(document.querySelector('.service-panel-close')!)();await drain();expect(state.drawerVisible).toBe(false);expect(overlay.hasAttribute('data-fluent-read-popup-viewport')).toBe(false);expect(overlay.hasAttribute('data-fluent-read-popup-short')).toBe(false)
  })
  it('翻译服务消化 Esc，服务选择先返回概览，概览再返回 Popup 主菜单',async()=>{
    executeServicePicker=true;await mount();
    const trigger=document.querySelector<HTMLElement>('.provider-summary')!;
    const overviewRow=()=>document.querySelector<HTMLElement>('[data-feature-service="default"]');
    const escape=(target:EventTarget)=>{
      const event=Object.assign(new win.Event('keydown',{bubbles:true,cancelable:true}),{key:'Escape',code:'Escape'});
      target.dispatchEvent(event);return event;
    };
    trigger.focus();eventOf(trigger)();
    for(const deadline=Date.now()+2000;Date.now()<deadline&&!overviewRow();){await drain();await new Promise(resolve=>setTimeout(resolve,2))}
    overviewRow()!.focus();eventOf(overviewRow()!)();await drain();
    const input=document.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(focused).toBe(input);
    expect(escape(input).defaultPrevented).toBe(true);await drain();
    expect(document.querySelector('[data-service-picker]')).toBeNull();
    expect(focused).toBe(overviewRow());
    expect(state.drawerVisible).toBe(true);
    expect(escape(overviewRow()!).defaultPrevented).toBe(true);await drain();
    expect(state.drawerVisible).toBe(false);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(escape(trigger).defaultPrevented).toBe(false);
    expect(close).not.toHaveBeenCalled();
  })
  it('快捷抽屉（悬停/划词/图片）、AI 精翻和打开的语言弹层均消化 Esc 返回上级而不关闭整个 Popup',async()=>{
    await mount();
    const escape=()=>{
      const event=Object.assign(new win.Event('keydown',{bubbles:true,cancelable:true}),{key:'Escape',code:'Escape'});
      document.dispatchEvent(event);return event;
    };
    for(const feature of ['hover','selection','image'] as const){
      await openFeature(feature);
      expect(state.drawerVisible).toBe(true);
      expect(escape().defaultPrevented).toBe(true);await drain();
      expect(state.drawerVisible).toBe(false);
    }
    state.openDrawer('services');await drain();
    expect(state.drawerVisible).toBe(true);expect(state.activeDrawer).toBe('services');
    expect(escape().defaultPrevented).toBe(true);await drain();
    expect(state.drawerVisible).toBe(false);
    const popper=document.createElement('div');
    popper.className='fluentread-popup-language-popper';
    popper.setAttribute('aria-hidden','false');
    document.body.appendChild(popper);
    try{
      expect(escape().defaultPrevented).toBe(true);
    }finally{
      popper.remove();
    }
    state.donationVisible=true;
    const enter=Object.assign(new win.Event('keydown',{bubbles:true,cancelable:true}),{key:'Enter',code:'Enter'});
    document.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false);
    expect(state.donationVisible).toBe(true);
    expect(escape().defaultPrevented).toBe(true);
    expect(state.donationVisible).toBe(false);
    expect(escape().defaultPrevented).toBe(false);
    expect(close).not.toHaveBeenCalled();
  })
  it('只在打开的实际 teleport 遮罩跟随键盘可见边界，根 popup 固有尺寸不变',async()=>{
    await mount();const rootStyle=document.documentElement.getAttribute('style'),bodyStyle=document.body.getAttribute('style'),add=vi.spyOn(viewport,'addEventListener'),remove=vi.spyOn(viewport,'removeEventListener')
    expect(document.querySelector('.popup-drawer-modal')).toBeNull();expect(add).not.toHaveBeenCalled()
    await openFeature('hover');const overlay=document.querySelector<HTMLElement>('body > .popup-drawer-modal')!
    expect(overlay).not.toBeNull();expect(overlay.hasAttribute('data-fluent-read-popup-viewport')).toBe(true)
    expect(overlay.style.getPropertyValue('--fluent-read-drawer-height')).toBe('600px');expect(add).toHaveBeenCalledTimes(2)
    Object.assign(viewport,{width:300,height:220,offsetLeft:10,offsetTop:45});viewport.dispatchEvent(new win.Event('resize'));viewport.dispatchEvent(new win.Event('scroll'))
    expect(viewportFrames.size).toBe(1);flushViewport()
    expect(overlay.style.getPropertyValue('--fluent-read-drawer-left')).toBe('10px');expect(overlay.style.getPropertyValue('--fluent-read-drawer-top')).toBe('45px')
    expect(overlay.style.getPropertyValue('--fluent-read-drawer-width')).toBe('300px');expect(overlay.style.getPropertyValue('--fluent-read-drawer-height')).toBe('220px')
    expect(document.documentElement.getAttribute('style')).toBe(rootStyle);expect(document.body.getAttribute('style')).toBe(bodyStyle)
    viewport.dispatchEvent(new win.Event('resize'));expect(viewportFrames.size).toBe(1);eventOf(document.querySelector('.drawer-header > button')!)();await drain()
    expect(remove).toHaveBeenCalledTimes(2);expect(viewportFrames.size).toBe(0);expect(overlay.hasAttribute('data-fluent-read-popup-viewport')).toBe(false)
    viewport.dispatchEvent(new win.Event('resize'));expect(viewportFrames.size).toBe(0)
  })
  it.each(['cached','pagehide','unmount'] as const)('%s 释放抽屉 viewport 订阅与已排队帧，旧遮罩不能回写',async reason=>{
    await mount();await openFeature('selection');const overlay=document.querySelector<HTMLElement>('.popup-drawer-modal')!,remove=vi.spyOn(viewport,'removeEventListener')
    viewport.dispatchEvent(new win.Event('scroll'));const queued=[...viewportFrames.values()];expect(queued).toHaveLength(1)
    if(reason==='cached')shown.value=false;else if(reason==='pagehide')win.dispatchEvent(new win.Event('pagehide'));else app.unmount()
    await drain();expect(remove).toHaveBeenCalledTimes(2);expect(viewportFrames.size).toBe(0)
    Object.assign(viewport,{height:100});queued.forEach(callback=>callback(0));expect(overlay.hasAttribute('data-fluent-read-popup-viewport')).toBe(false)
    if(reason==='cached'){shown.value=true;await drain();expect(state.drawerVisible).toBe(false);await openFeature('selection');expect(document.querySelector<HTMLElement>('.popup-drawer-modal')!.style.getPropertyValue('--fluent-read-drawer-height')).toBe('100px')}
  })
  it('缺少 VisualViewport 时用布局边界打开抽屉，恢复页面事件可更新且关闭释放',async()=>{
    win.visualViewport=undefined;await mount();await openFeature('hover');const overlay=document.querySelector<HTMLElement>('.popup-drawer-modal')!
    expect(overlay.style.getPropertyValue('--fluent-read-drawer-width')).toBe('320px');expect(overlay.style.getPropertyValue('--fluent-read-drawer-height')).toBe('600px')
    win.innerHeight=250;win.dispatchEvent(new win.Event('pageshow'));flushViewport();expect(overlay.style.getPropertyValue('--fluent-read-drawer-height')).toBe('250px')
    eventOf(document.querySelector('.drawer-header > button')!)();await drain();win.dispatchEvent(new win.Event('resize'));expect(viewportFrames.size).toBe(0)
  })
  async function safariFree(granted: string[] = []) {
    config.service='freeTranslation';config.freeTranslationOrder=['microsoft','google'];fixture.capabilities.browser='safari'
    readAccess.mockResolvedValue({supported:true,grantedIds:granted,preferredGrant:{id:'microsoft',origins:['https://edge.microsoft.com/*']}})
    await mount();await drain()
  }
  it('Safari授权是新译click的同步首个副作用，仅一次单线路请求；完整复核后才发页面动作',async()=>{
    await safariFree();const gate=deferred<boolean>();requestAccess.mockReturnValue(gate.promise)
    const queries=getTab.mock.calls.length,reads=readAccess.mock.calls.length,order=[...state.config.freeTranslationOrder]
    const pending=eventOf(button('page-translation'))()
    expect(requestAccess).toHaveBeenCalledWith('microsoft');expect(getTab).toHaveBeenCalledTimes(queries);expect(readAccess).toHaveBeenCalledTimes(reads);expect(commands()).toHaveLength(0)
    eventOf(button('section-translation'))();expect(requestAccess).toHaveBeenCalledTimes(1)
    readAccess.mockResolvedValue({supported:true,grantedIds:['microsoft'],preferredGrant:{id:'google',origins:[]}});gate.resolve(true);await pending;await drain()
    expect(commands().map(call=>call[1].action)).toEqual(['fullPage']);expect(state.config.freeTranslationOrder).toEqual(order)
    readAccess.mockClear();requestAccess.mockClear();await eventOf(button('page-translation'))();expect(commands().at(-1)![1].action).toBe('restore');expect(readAccess).not.toHaveBeenCalled();expect(requestAccess).not.toHaveBeenCalled()
  })
  it.each(['denied','partial','throws','rejects'] as const)('Safari授权%s不继续、不尝试第二线路，保留配置顺序',async result=>{
    await safariFree();const before=JSON.stringify(state.config.freeTranslationOrder)
    requestAccess.mockImplementation(()=>{if(result==='throws')throw Error('fixture');if(result==='rejects')return Promise.reject(Error('fixture'));return Promise.resolve(result!=='denied')})
    await eventOf(button('page-translation'))();await drain();expect(commands()).toHaveLength(0);expect(requestAccess).toHaveBeenCalledWith('microsoft');expect(JSON.stringify(state.config.freeTranslationOrder)).toBe(before)
    expect(state.freePoolBusy).toBe(false);expect(state.freePoolError||state.notice).toMatch(/safari\.freePool\.(?:error|requestDenied)/)
    if(result==='denied'||result==='partial')expect(document.querySelector('[data-testid="safari-free-pool"]')?.textContent).toContain('safari.freePool.requestDenied')
  })
  it.each(['language','service','tab','cached','unmount'] as const)('Safari授权等待期间%s失效，迟到许可不能翻译',async reason=>{
    await safariFree();const gate=deferred<boolean>();requestAccess.mockReturnValue(gate.promise);const pending=eventOf(button('page-translation'))()
    if(reason==='language')state.config.to='ja'
    if(reason==='service')state.config.service='microsoft'
    if(reason==='tab'){getTab.mockResolvedValue([{id:8,windowId:3,url:'https://example.net/b'}]);tabEvent('onActivated',{tabId:8,windowId:3})}
    if(reason==='cached')shown.value=false
    if(reason==='unmount')app.unmount()
    await drain();gate.resolve(true);await pending;await drain();expect(commands()).toHaveLength(0)
  })
  it('Safari权限读取异常明确反馈且不request；已授权与Chrome固定服务不请求权限',async()=>{
    config.service='freeTranslation';fixture.capabilities.browser='safari';readAccess.mockRejectedValue(Error('API unavailable'));await mount();await drain()
    expect(document.querySelector('[data-testid="safari-free-pool"]')?.textContent).toContain('safari.freePool.error');await eventOf(button('page-translation'))();expect(requestAccess).not.toHaveBeenCalled();expect(commands()).toHaveLength(0)
    state.config.service='google';await drain();await eventOf(button('page-translation'))();expect(commands()).toHaveLength(1);expect(requestAccess).not.toHaveBeenCalled()
  })
  it.each([false,true])('Safari诊断重试先同步授权并保留root恢复再译语义：已有译文=%s',async translated=>{
    await safariFree();runtimeEvent({type:'fullPageTranslationState',isTranslated:translated,toolbarStatus:'error',documentToken:'popup-fixture-document',diagnostic:{code:'configuration'}},{id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0});await drain();
    await openDiagnosticDetails();
    const gate=deferred<boolean>();requestAccess.mockImplementation(()=>{permissionEvent('added');return gate.promise});
    const retry=[...document.querySelectorAll('.diagnostic-actions button')].find(node=>node.textContent==='重试')!;const pending=eventOf(retry)();
    expect(requestAccess).toHaveBeenCalledWith('microsoft');expect(commands()).toHaveLength(0);
    readAccess.mockResolvedValue({supported:true,grantedIds:['microsoft'],preferredGrant:null});gate.resolve(true);await pending;await drain();
    expect(commands().map(call=>call[1].action)).toEqual(translated?['restore','fullPage']:['fullPage']);
  })
  it('Safari诊断已授权重试的来源等待同样可被撤权取消',async()=>{
    await safariFree(['microsoft']);runtimeEvent({type:'fullPageTranslationState',isTranslated:false,toolbarStatus:'error',documentToken:'popup-fixture-document',diagnostic:{code:'configuration'}},{id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0});await drain();
    await openDiagnosticDetails();
    const gate=deferred<any>();getTab.mockReturnValue(gate.promise);const retry=[...document.querySelectorAll('.diagnostic-actions button')].find(node=>node.textContent==='重试')!;const pending=eventOf(retry)();await drain();
    readAccess.mockResolvedValue({supported:true,grantedIds:[],preferredGrant:{id:'microsoft',origins:[]}});permissionEvent('removed');gate.resolve([{id:7,windowId:3,url:'https://example.com/a'}]);await pending;await drain();expect(commands()).toHaveLength(0);
  })
  it('P2 mounted revoke refreshes actual access and permits explicit reauthorization',async()=>{
    await safariFree(['microsoft']);expect(state.freePoolAccess.grantedIds).toEqual(['microsoft'])
    readAccess.mockResolvedValue({supported:true,grantedIds:[],preferredGrant:{id:'microsoft',origins:[]}})
    permissionEvent('removed');await drain();expect(state.freePoolAccess.grantedIds).toEqual([])
    expect(document.querySelector('[data-testid="safari-free-pool"]')?.textContent).toContain('safari.freePool.needsAccess')
    requestAccess.mockResolvedValue(false);await eventOf(button('page-translation'))();expect(requestAccess).toHaveBeenCalledTimes(1);expect(commands()).toHaveLength(0)
    readAccess.mockResolvedValue({supported:true,grantedIds:[],preferredGrant:null})
    permissionEvent('removed');await drain()
    expect(document.querySelector('[data-testid="safari-free-pool"]')?.textContent).toContain('safari.freePool.needsAccess')
  })
  it('P2 external grant refreshes available set without auto translation',async()=>{
    await safariFree();readAccess.mockResolvedValue({supported:true,grantedIds:['microsoft'],preferredGrant:null})
    permissionEvent('added');await drain();expect(state.freePoolAccess.grantedIds).toEqual(['microsoft']);expect(commands()).toHaveLength(0);expect(requestAccess).not.toHaveBeenCalled()
  })
  it('P2 own synchronous added and focus retain the first click then translate exactly once',async()=>{
    await safariFree();const gate=deferred<boolean>()
    requestAccess.mockImplementation(()=>{permissionEvent('added');win.dispatchEvent(new win.Event('focus'));return gate.promise})
    const before=readAccess.mock.calls.length,pending=eventOf(button('page-translation'))()
    expect(requestAccess).toHaveBeenCalledTimes(1);expect(readAccess).toHaveBeenCalledTimes(before);expect(commands()).toHaveLength(0)
    readAccess.mockResolvedValue({supported:true,grantedIds:['microsoft'],preferredGrant:null});gate.resolve(true);await pending;await drain()
    expect(commands().map(call=>call[1].action)).toEqual(['fullPage']);expect(state.freePoolBusy).toBe(false)
  })
  it.each([{event:'focus',late:'success'},{event:'visible',late:'reject'}] as const)('Safari ready 按下与点击之间的 $event 重查不吞首次同步授权，旧读取 $late 不回写新上下文',async({event,late})=>{
    await safariFree();const refresh=deferred<any>(),grant=deferred<boolean>()
    readAccess.mockReturnValueOnce(refresh.promise);requestAccess.mockReturnValue(grant.promise)
    const queries=getTab.mock.calls.length,reads=readAccess.mock.calls.length
    const trigger=button('page-translation');expect(trigger.hasAttribute('disabled')).toBe(false)
    trigger.dispatchEvent(new win.Event('pointerdown',{bubbles:true}))
    if(event==='focus')win.dispatchEvent(new win.Event('focus'))
    else{Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});document.dispatchEvent(new win.Event('visibilitychange'))}
    await drain()
    expect(readAccess).toHaveBeenCalledTimes(reads+1);expect(requestAccess).not.toHaveBeenCalled();expect(commands()).toHaveLength(0)
    const enabledAtClick=!button('page-translation').hasAttribute('disabled'),pending=eventOf(button('page-translation'))()
    // 同时验证真实模板的 disabled 和处理函数；Linkedom 不模拟原生 disabled 对 click 的抑制。
    expect(requestAccess).toHaveBeenCalledTimes(1);expect(requestAccess).toHaveBeenCalledWith('microsoft');expect(enabledAtClick).toBe(true)
    expect(readAccess).toHaveBeenCalledTimes(reads+1);expect(getTab).toHaveBeenCalledTimes(queries);expect(commands()).toHaveLength(0)
    grant.resolve(false);await pending;await drain()
    expect(commands()).toHaveLength(0);expect(state.freePoolError).toBe('safari.freePool.requestDenied')
    state.config.service='google';await drain();expect(state.freePoolAccess).toBeNull();expect(state.freePoolError).toBe('')
    if(late==='success')refresh.resolve({supported:true,grantedIds:['microsoft'],preferredGrant:null});else refresh.reject(Error('old focus read failed'))
    await drain();expect(state.freePoolAccess).toBeNull();expect(state.freePoolLoading).toBe(false);expect(state.freePoolError).toBe('')
    expect(requestAccess).toHaveBeenCalledTimes(1);expect(commands()).toHaveLength(0)
  })
  it.each(['revoked','rejects'] as const)('Safari 旧 grant 点击后必须 fresh read，%s 不发送翻译也不异步补申请',async result=>{
    await safariFree(['microsoft']);const background=deferred<any>(),fresh=deferred<any>()
    const reads=readAccess.mock.calls.length,queries=getTab.mock.calls.length
    readAccess.mockReturnValueOnce(background.promise).mockReturnValueOnce(fresh.promise)
    win.dispatchEvent(new win.Event('focus'));await drain()
    expect(state.freePoolAccess.grantedIds).toEqual(['microsoft']);expect(button('page-translation').hasAttribute('disabled')).toBe(false)
    const pending=eventOf(button('page-translation'))()
    expect(readAccess).toHaveBeenCalledTimes(reads+2);expect(getTab).toHaveBeenCalledTimes(queries);expect(requestAccess).not.toHaveBeenCalled();expect(commands()).toHaveLength(0)
    background.resolve({supported:true,grantedIds:['google'],preferredGrant:null});await drain()
    expect(state.freePoolAccess).toBeNull();expect(state.freePoolBusy).toBe(true);expect(commands()).toHaveLength(0)
    if(result==='revoked')fresh.resolve({supported:true,grantedIds:[],preferredGrant:{id:'microsoft',origins:[]}});else fresh.reject(Error('current access read failed'))
    await pending;await drain()
    expect(state.freePoolError).toBe(result==='revoked'?'safari.freePool.requestDenied':'safari.freePool.error')
    expect(state.freePoolAccess?.grantedIds||[]).toEqual([]);expect(state.freePoolBusy).toBe(false);expect(state.freePoolLoading).toBe(false)
    expect(requestAccess).not.toHaveBeenCalled();expect(commands()).toHaveLength(0)
  })
  it('Safari ready 焦点复查失败清空旧许可并明确反馈，不自动申请或翻译',async()=>{
    await safariFree(['microsoft']);const refresh=deferred<any>();readAccess.mockReturnValueOnce(refresh.promise)
    win.dispatchEvent(new win.Event('focus'));await drain();expect(state.freePoolAccess.grantedIds).toEqual(['microsoft'])
    refresh.reject(Error('focus access read failed'));await drain()
    expect(state.freePoolAccess).toBeNull();expect(state.freePoolLoading).toBe(false);expect(state.freePoolError).toBe('safari.freePool.error')
    expect(requestAccess).not.toHaveBeenCalled();expect(commands()).toHaveLength(0)
  })
  it('P2 removal during grant discards late granted result and retains explicit retry',async()=>{
    await safariFree();const gate=deferred<boolean>();requestAccess.mockReturnValue(gate.promise)
    const pending=eventOf(button('page-translation'))();permissionEvent('removed');await drain();readAccess.mockResolvedValue({supported:true,grantedIds:['microsoft'],preferredGrant:null});gate.resolve(true);await pending;await drain()
    expect(commands()).toHaveLength(0);expect(state.freePoolAccess.grantedIds).toEqual([]);expect(state.freePoolBusy).toBe(false)
  })
  it('P2 removal after grant while source-tab lookup waits cancels the continuation',async()=>{
    await safariFree();const tab=deferred<any>();getTab.mockReturnValue(tab.promise);requestAccess.mockResolvedValue(true);readAccess.mockResolvedValue({supported:true,grantedIds:['microsoft'],preferredGrant:null})
    const pending=eventOf(button('page-translation'))();await drain();expect(state.freePoolBusy).toBe(true);expect(commands()).toHaveLength(0)
    readAccess.mockResolvedValue({supported:true,grantedIds:[],preferredGrant:{id:'microsoft',origins:[]}});permissionEvent('removed');await drain();tab.resolve([{id:7,windowId:3,url:'https://example.com/a'}]);await pending;await drain();expect(commands()).toHaveLength(0)
  })
  it('P2 already granted translation waiting for source tab is invalidated by removal',async()=>{
    await safariFree(['microsoft']);const tab=deferred<any>();getTab.mockReturnValue(tab.promise)
    const pending=eventOf(button('page-translation'))();await drain();expect(commands()).toHaveLength(0);expect(requestAccess).not.toHaveBeenCalled()
    readAccess.mockResolvedValue({supported:true,grantedIds:[],preferredGrant:{id:'microsoft',origins:[]}});permissionEvent('removed');await drain();tab.resolve([{id:7,windowId:3,url:'https://example.com/a'}]);await pending;await drain();expect(commands()).toHaveLength(0)
  })
  it('P2 already granted section on translated page is invalidated by removal',async()=>{
    await safariFree(['microsoft']);state.pageState.translated=true;await drain();const tab=deferred<any>();getTab.mockReturnValue(tab.promise)
    const pending=eventOf(button('section-translation'))();await drain();expect(commands()).toHaveLength(0)
    readAccess.mockResolvedValue({supported:true,grantedIds:[],preferredGrant:{id:'microsoft',origins:[]}});permissionEvent('removed');await drain();tab.resolve([{id:7,windowId:3,url:'https://example.com/a'}]);await pending;await drain();expect(commands()).toHaveLength(0)
  })
  it('P2 removal does not cancel pending restore-original action',async()=>{
    await safariFree(['microsoft']);state.pageState.translated=true;await drain();const tab=deferred<any>();getTab.mockReturnValue(tab.promise)
    const pending=eventOf(button('page-translation'))();await drain();permissionEvent('removed');await drain();tab.resolve([{id:7,windowId:3,url:'https://example.com/a'}]);await pending;await drain()
    expect(commands().map(call=>call[1].action)).toEqual(['restore']);expect(requestAccess).not.toHaveBeenCalled()
  })
  it('P2 removal does not cancel a different service pending page action',async()=>{
    await safariFree(['microsoft']);state.config.service='google';await drain();const tab=deferred<any>();getTab.mockReturnValue(tab.promise)
    const pending=eventOf(button('page-translation'))();await drain();permissionEvent('removed');await drain();tab.resolve([{id:7,windowId:3,url:'https://example.com/a'}]);await pending;await drain()
    expect(commands().map(call=>call[1].action)).toEqual(['fullPage']);expect(requestAccess).not.toHaveBeenCalled()
  })
  it('P2 removed invalidates an older access read',async()=>{
    const gate=deferred<any>();config.service='freeTranslation';config.freeTranslationOrder=['microsoft'];fixture.capabilities.browser='safari';readAccess.mockReturnValueOnce(gate.promise)
    await mount();readAccess.mockResolvedValue({supported:true,grantedIds:[],preferredGrant:{id:'microsoft',origins:[]}});permissionEvent('removed');await drain()
    gate.resolve({supported:true,grantedIds:['microsoft'],preferredGrant:null});await drain();expect(state.freePoolAccess.grantedIds).toEqual([])
  })
  it('P2 native event absence still refreshes on focus and visible return',async()=>{
    await safariFree(['microsoft']);readAccess.mockResolvedValue({supported:true,grantedIds:[],preferredGrant:{id:'microsoft',origins:[]}})
    win.dispatchEvent(new win.Event('focus'));await drain();expect(state.freePoolAccess.grantedIds).toEqual([])
    const readsBeforeHidden=readAccess.mock.calls.length
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new win.Event('visibilitychange'));await drain();expect(readAccess).toHaveBeenCalledTimes(readsBeforeHidden)
    readAccess.mockResolvedValue({supported:true,grantedIds:['microsoft'],preferredGrant:null});Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});document.dispatchEvent(new win.Event('visibilitychange'));await drain();expect(state.freePoolAccess.grantedIds).toEqual(['microsoft'])
  })
  it('P2 stale Safari free-pool settlements after invalidation never overwrite current state',async()=>{
    await safariFree(['microsoft'])
    const staleRefresh=deferred<any>();readAccess.mockReturnValueOnce(staleRefresh.promise)
    win.dispatchEvent(new win.Event('focus'))
    staleRefresh.resolve({supported:true,grantedIds:['google'],preferredGrant:null})
    readAccess.mockResolvedValue({supported:true,grantedIds:[],preferredGrant:{id:'microsoft',origins:[]}})
    permissionEvent('removed');await drain();expect(state.freePoolAccess.grantedIds).toEqual([])

    requestAccess.mockImplementationOnce(()=>{permissionEvent('removed');throw Error('sync request throw')})
    await eventOf(button('page-translation'))();await drain();expect(state.freePoolError).toBe('');expect(commands()).toHaveLength(0)

    const deniedGate=deferred<boolean>();requestAccess.mockReturnValueOnce(deniedGate.promise)
    const deniedPending=eventOf(button('page-translation'))();permissionEvent('removed');deniedGate.resolve(false);await deniedPending;await drain()
    expect(state.freePoolError).toBe('');expect(commands()).toHaveLength(0)

    const rejectedGate=deferred<boolean>();requestAccess.mockReturnValueOnce(rejectedGate.promise)
    const rejectedPending=eventOf(button('page-translation'))();permissionEvent('removed');rejectedGate.reject(Error('late request error'));await rejectedPending;await drain()
    expect(state.freePoolError).toBe('');expect(commands()).toHaveLength(0)

    readAccess.mockResolvedValue({supported:true,grantedIds:['microsoft'],preferredGrant:null})
    permissionEvent('added');await drain();expect(state.freePoolAccess.grantedIds).toEqual(['microsoft'])
    const stalePostRead=deferred<any>();readAccess.mockReturnValueOnce(stalePostRead.promise)
    const postPending=eventOf(button('page-translation'))()
    stalePostRead.resolve({supported:true,grantedIds:['microsoft'],preferredGrant:null})
    readAccess.mockResolvedValue({supported:true,grantedIds:[],preferredGrant:{id:'microsoft',origins:[]}})
    permissionEvent('removed');await postPending;await drain()
    expect(state.freePoolAccess.grantedIds).toEqual([]);expect(commands()).toHaveLength(0)
  })
  it('P2 cached inactive popup rechecks on reactivation and releases event listener on close',async()=>{
    await safariFree(['microsoft']);shown.value=false;await drain();const before=readAccess.mock.calls.length
    readAccess.mockResolvedValue({supported:true,grantedIds:[],preferredGrant:{id:'microsoft',origins:[]}});permissionEvent('removed');await drain();expect(readAccess).toHaveBeenCalledTimes(before)
    shown.value=true;await drain();expect(state.freePoolAccess.grantedIds).toEqual([]);app.unmount();await drain();expect(permissionEvents.size).toBe(0)
    const closed=readAccess.mock.calls.length;permissionEvent('added');win.dispatchEvent(new win.Event('focus'));expect(readAccess).toHaveBeenCalledTimes(closed)
  })
  it('Safari persisted pagehide/pageshow 恢复当前按钮但不复活旧回调或在途翻译',async()=>{
    await safariFree(['microsoft'])
    const exits=handoff.mock.calls.length
    const stale=eventOf(button('page-translation')),lookup=deferred<Array<{id:number;windowId:number;url:string}>>()
    getTab.mockReturnValueOnce(lookup.promise)
    const lookups=getTab.mock.calls.length,pending=stale();await drain()
    expect(getTab).toHaveBeenCalledTimes(lookups+1)
    expect(commands()).toHaveLength(0);expect(requestAccess).not.toHaveBeenCalled()
    const hide=new win.Event('pagehide');Object.defineProperty(hide,'persisted',{value:true});win.dispatchEvent(hide);await drain()
    expect(handoff).toHaveBeenCalledTimes(exits+1)
    readAccess.mockResolvedValue({supported:true,grantedIds:[],preferredGrant:{id:'microsoft',origins:['https://edge.microsoft.com/*']}})
    const restoredStateReads=send.mock.calls.filter(call=>call[1].type==='getFullPageTranslationState').length,restoredReads=readAccess.mock.calls.length
    const show=new win.Event('pageshow');Object.defineProperty(show,'persisted',{value:true});win.dispatchEvent(show);await drain()
    expect(send.mock.calls.filter(call=>call[1].type==='getFullPageTranslationState')).toHaveLength(restoredStateReads+1);expect(readAccess.mock.calls.length).toBeGreaterThan(restoredReads)
    expect(requestAccess).not.toHaveBeenCalled();expect(commands()).toHaveLength(0)
    lookup.resolve([{id:7,windowId:3,url:'https://example.com/a'}]);await pending;await drain()
    await stale();await drain()
    expect(requestAccess).not.toHaveBeenCalled();expect(commands()).toHaveLength(0)
    requestAccess.mockResolvedValue(false)
    const reads=readAccess.mock.calls.length,queries=getTab.mock.calls.length
    const current=eventOf(button('page-translation'))()
    // 新按钮必须在任何 await、授权复查或标签页查询之前同步申请一次；恢复事件本身不申请或翻译。
    expect(requestAccess).toHaveBeenCalledTimes(1);expect(requestAccess).toHaveBeenCalledWith('microsoft')
    expect(readAccess).toHaveBeenCalledTimes(reads);expect(getTab).toHaveBeenCalledTimes(queries)
    await current;await drain();expect(commands()).toHaveLength(0)
    win.dispatchEvent(hide);await drain();expect(handoff).toHaveBeenCalledTimes(exits+2)
    app.unmount();await drain();expect(handoff).toHaveBeenCalledTimes(exits+2)
    const closedQueries=getTab.mock.calls.length,closedReads=readAccess.mock.calls.length
    expect(state.pageExited).toBe(true)
    win.dispatchEvent(show);await drain()
    expect(state.pageExited).toBe(true)
    expect(getTab).toHaveBeenCalledTimes(closedQueries);expect(readAccess).toHaveBeenCalledTimes(closedReads)
    expect(requestAccess).toHaveBeenCalledTimes(1);expect(commands()).toHaveLength(0)
  })
  it('P2 denial updates after language switch and delayed lazy bundle without another request',async()=>{
    localized=true;await safariFree();requestAccess.mockResolvedValue(false);await eventOf(button('page-translation'))();await drain()
    expect(state.freePoolStatus).toBe(catalogs['zh-CN']['safari.freePool.requestDenied']);const reads=readAccess.mock.calls.length
    locale.value='en-US';await drain();englishLoaded=true;bundleRevision.value++;await drain()
    expect(state.freePoolStatus).toBe(catalogs['en-US']['safari.freePool.requestDenied']);expect(readAccess).toHaveBeenCalledTimes(reads);expect(requestAccess).toHaveBeenCalledTimes(1)
  })
  it('Popup 来源解析接受零和安全整数，无参数继续查询活动网页',async()=>{
    const query=vi.fn(async()=>[{id:99}]),get=vi.fn(async(id:number)=>({id}));const normal=createPopupTabSource('?other=1',{query,get})
    expect(normal).toMatchObject({fixed:false,sourceTabId:null});await expect(normal.getTab()).resolves.toEqual({id:99});query.mockResolvedValueOnce([]);await expect(normal.getTab()).resolves.toBeUndefined()
    for(const id of [0,7,Number.MAX_SAFE_INTEGER]){const source=createPopupTabSource(`?sourceTabId=${id}`,{query,get});expect(source).toMatchObject({fixed:true,sourceTabId:id});await expect(source.getTab()).resolves.toEqual({id})}
    expect(query).toHaveBeenCalledTimes(2)
  })
  it('后台授权来源覆盖查询参数并固定操作网页',async()=>{
    const query=vi.fn(async()=>[{id:99}]),get=vi.fn(async(id:number)=>({id}));const source=createPopupTabSource('?sourceTabId=99',{query,get},7)
    expect(source).toMatchObject({fixed:true,sourceTabId:7});await expect(source.getTab()).resolves.toEqual({id:7});expect(query).not.toHaveBeenCalled()
  })
  it('错误或重复的来源参数与失效来源不回退到活动网页',async()=>{
    const query=vi.fn(async()=>[{id:99}]),get=vi.fn(async(_id:number)=>({id:7}));for(const search of ['?sourceTabId=','?sourceTabId=-1','?sourceTabId=1.5','?sourceTabId=Infinity','?sourceTabId=NaN','?sourceTabId=00','?sourceTabId=9007199254740992','?sourceTabId=7&sourceTabId=8']){const source=createPopupTabSource(search,{query,get});expect(source).toMatchObject({fixed:true,sourceTabId:null});await expect(source.getTab()).rejects.toThrow('无效的 Popup 来源标签页')}
    expect(get).not.toHaveBeenCalled();get.mockRejectedValueOnce(new Error('closed source'));await expect(createPopupTabSource('?sourceTabId=7',{query,get}).getTab()).rejects.toThrow('closed source');expect(query).not.toHaveBeenCalled()
  })
  it('固定来源面板固定来源网页，翻译/恢复不受其它窗口或活动标签页影响',async()=>{
    win.location.search='?sourceTabId=7';getTab.mockResolvedValue([{id:99,windowId:10,url:'extension://popup.html'}]);await mount()
    expect(state.currentSiteDomain).toBe('example.com');expect(getTab).not.toHaveBeenCalled();expect(getSourceTab).toHaveBeenCalledWith(7)
    const reads=getSourceTab.mock.calls.length;tabEvent('onActivated',{tabId:8,windowId:3});tabEvent('onActivated',{tabId:99,windowId:10});tabEvent('onUpdated',8,{status:'loading'},{id:8,windowId:3,active:true});tabEvent('onRemoved',8);await drain();expect(getSourceTab).toHaveBeenCalledTimes(reads)
    await eventOf(button('page-translation'))();await drain();await eventOf(button('page-translation'))();await drain()
    expect(commands().map(call=>[call[0],call[1].action])).toEqual([[7,'fullPage'],[7,'restore']]);expect(getTab).not.toHaveBeenCalled()
    getSourceTab.mockResolvedValue({id:7,windowId:4,url:'https://example.net/b'});tabEvent('onUpdated',7,{url:'https://example.net/b'},{id:7,windowId:4,active:false});await drain();expect(state.currentSiteDomain).toBe('example.net')
  })
  it('固定来源面板文档入口读取来源 PDF，源网页关闭后不切换到其它网页',async()=>{
    win.location.search='?sourceTabId=7';getSourceTab.mockResolvedValue({id:7,windowId:3,url:'https://example.com/paper.pdf'});await mount()
    await eventOf(document.querySelector('[data-feature="document-translation"]')!)();expect(createTab).toHaveBeenCalledWith({url:'extension://document.html#pdf=https%3A%2F%2Fexample.com%2Fpaper.pdf'});expect(getTab).not.toHaveBeenCalled()
    createTab.mockClear();close.mockClear();const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});getSourceTab.mockRejectedValue(new Error('source removed'));tabEvent('onRemoved',7);await drain();expect(state.currentTabId).toBeNull();expect(state.currentSiteDomain).toBe('')
    await eventOf(document.querySelector('[data-feature="document-translation"]')!)();expect(createTab).not.toHaveBeenCalled();expect(close).not.toHaveBeenCalled();expect(getTab).not.toHaveBeenCalled();warn.mockRestore()
  })
  it('信息高亮偏好与旧入口配置不进入 Popup，也不启动页面高亮消息',async()=>{
    config.informationHighlight.mode='keywords';config.informationHighlight.enabled=true;Object.assign(config.popupQuickFeatureVisibility,{highlight:true});(config.popupQuickFeatureOrder as string[]).push('highlight')
    vi.useFakeTimers({toFake:['setInterval','clearInterval']});await mount()
    expect(document.querySelector('[data-popup-quick-feature="highlight"]')).toBeNull()
    expect(document.querySelector('[data-information-highlight-drawer]')).toBeNull()
    expect(state.visiblePopupQuickFeatureIds).not.toContain('highlight')
    await openFeature('hover');config.informationHighlight.enabled=false;subscribe(config);state.config.on=false;state.config.on=true
    getTab.mockResolvedValue([{id:8,windowId:3,url:'https://example.net/b'}]);tabEvent('onUpdated',7,{status:'loading'},{id:7,windowId:3,active:true});await drain()
    vi.advanceTimersByTime(10000);await drain()
    const messages=[...send.mock.calls.map(call=>call[1]),...runtimeSend.mock.calls.map(call=>call[0])]
    expect(messages.filter(message=>String(message?.type).includes('INFORMATION_HIGHLIGHT'))).toEqual([])
  })
  it('启动状态晚到不覆盖完成的翻译；原有站点规则也不让读取自行失效',async()=>{
    config.alwaysTranslateDomains=['example.com'];const old=deferred();send.mockImplementationOnce(()=>old.promise);await mount();await eventOf(button('page-translation'))();old.resolve({isTranslated:false});await drain();expect(button('page-translation').getAttribute('aria-pressed')).toBe('true');expect(commands()).toHaveLength(1)
  })
  it('已有始终翻译站点仍接受真实启动状态，恢复按钮与页面一致',async()=>{
    config.alwaysTranslateDomains=['example.com'];send.mockResolvedValueOnce({isTranslated:true});await mount();expect(button('page-translation').getAttribute('aria-pressed')).toBe('true');await eventOf(button('page-translation'))();expect(commands()[0][1].action).toBe('restore')
  })
  it('真实运行时结果仅接受当前扩展、顶层frame和当前文档，卸载后解除订阅',async()=>{
    await mount();expect(runtimeEvents.size).toBe(1)
    const sender={id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0}
    const failure={type:'fullPageTranslationState',isTranslated:true,toolbarStatus:'error',documentToken:'popup-fixture-document',diagnostic:{code:'authentication',actions:['export'],titleKey:'PRIVATE',message:'PRIVATE body'}}
    for(const rejected of [
      {...sender,id:'other-extension'}, {...sender,frameId:1}, {...sender,tab:{id:8,url:sender.url}},
      {...sender,url:'https://example.com/old'}, {...sender,tab:{id:7,url:'https://example.com/old'}},
    ]){runtimeEvent(failure,rejected);await drain();expect(button('page-translation').getAttribute('aria-pressed')).toBe('false');expect(document.querySelector('.fluentread-diagnostic')).toBeNull()}
    runtimeEvent({...failure,type:'other-state'},sender);await drain();expect(document.querySelector('.fluentread-diagnostic')).toBeNull()
    runtimeEvent({...failure,documentToken:'old-document-at-same-url'},sender);await drain();expect(document.querySelector('.fluentread-diagnostic')).toBeNull()
    runtimeEvent({...failure,documentToken:undefined},sender);await drain();expect(document.querySelector('.fluentread-diagnostic')).toBeNull()
    runtimeEvent({type:'fullPageTranslationState',isTranslated:true,toolbarStatus:'translated',documentToken:'popup-fixture-document'},sender);await drain()
    expect(button('page-translation').getAttribute('aria-pressed')).toBe('true');expect(document.querySelector('.first-use-hint')).toBeNull()
    runtimeEvent(failure,sender);await waitForAsyncSelector('.fluentread-diagnostic')
    const diagnostic=document.querySelector('.fluentread-diagnostic')!;expect(diagnostic.getAttribute('data-diagnostic-code')).toBe('authentication');expect(diagnostic.textContent).toContain('服务验证失败');expect(diagnostic.textContent).not.toContain('PRIVATE');expectCollapsedDiagnostic()
    shown.value=false;await drain();runtimeEvent({type:'fullPageTranslationState',isTranslated:false,toolbarStatus:'idle',documentToken:'popup-fixture-document'},sender);expect(state.pageTranslated).toBe(true)
    app.unmount();expect(runtimeEvents.size).toBe(0)
  })
  it('实际诊断动作遇到设置、刷新和重试失败时保留可见的安全恢复入口',async()=>{
    await mount()
    const sender={id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0}
    const publish=async(code:string)=>{runtimeEvent({type:'fullPageTranslationState',isTranslated:false,toolbarStatus:'error',documentToken:'popup-fixture-document',diagnostic:{code}},sender);await waitForAsyncSelector('.fluentread-diagnostic');expectCollapsedDiagnostic();await openDiagnosticDetails()}
    const action=(id:string)=>{const node=document.querySelector(`[data-diagnostic-action="${id}"]`);expect(node).not.toBeNull();return eventOf(node!)}
    await publish('authentication');createTab.mockRejectedValueOnce(Error('PRIVATE service tab error'));action('services')();await drain()
    expect(document.querySelector('.notice')).toBeNull();expect(document.querySelector('[data-diagnostic-code="authentication"]')).not.toBeNull();expect(close).not.toHaveBeenCalled()
    await publish('context-invalid');getTab.mockRejectedValueOnce(Error('PRIVATE query error'));action('refresh')();await drain()
    expect(document.querySelector('.notice')).toBeNull();expect(document.querySelector('[data-diagnostic-code="context-invalid"]')).not.toBeNull();expect(reloadTab).not.toHaveBeenCalled()
    reloadTab.mockRejectedValueOnce(Error('PRIVATE reload error'));action('refresh')();await drain()
    expect(document.querySelector('.notice')).toBeNull();expect(close).not.toHaveBeenCalled()
    await publish('timeout');send.mockRejectedValueOnce(Error('Failed to fetch PRIVATE provider body'));action('retry')();await waitForAsyncSelector('[data-diagnostic-code="network"]')
    expect(document.querySelector('[data-diagnostic-code="network"]')).not.toBeNull();expect(document.querySelector('.fluentread-diagnostic')!.textContent).toContain('服务连接失败');expect(document.body.textContent).not.toContain('PRIVATE');expect(button('page-translation').hasAttribute('disabled')).toBe(false)
    // 用户主动触发的重试硬失败自动展开恢复浮层，并可经忽略关闭且焦点回到主按钮。
    expect(document.querySelector('[data-diagnostic-details-toggle]')!.getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelector('[data-diagnostic-details]')).not.toBeNull()
    eventOf(document.querySelector('[data-diagnostic-dismiss]')!)();await drain();expect(document.querySelector('.fluentread-diagnostic')).toBeNull();expect(focused).toBe(button('page-translation'))
  })
  it.each(['cached','pagehide','service','unmount'] as const)('打开的诊断浮层在%s上下文失效时卸载并释放document/window监听',async reason=>{
    await mount();runtimeEvent({type:'fullPageTranslationState',isTranslated:true,toolbarStatus:'error',documentToken:'popup-fixture-document',diagnostic:{code:'authentication'}},{id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0});await drain()
    const addDocument=vi.spyOn(document,'addEventListener'),removeDocument=vi.spyOn(document,'removeEventListener')
    // Linkedom通过window代理提供事件方法，属性描述符不存在；包住真实端口而非spyOn不存在的描述符。
    const addWindow=vi.fn(win.addEventListener.bind(win)),removeWindow=vi.fn(win.removeEventListener.bind(win))
    win.addEventListener=addWindow;win.removeEventListener=removeWindow
    await openDiagnosticDetails();await eventOf(document.querySelector('[data-diagnostic-preview]')!)();await drain()
    const documentOwners=addDocument.mock.calls.filter(call=>['pointerdown','focusin','scroll'].includes(call[0] as string)),windowOwners=addWindow.mock.calls.filter(call=>call[0]==='resize')
    expect(documentOwners).toHaveLength(3);expect(windowOwners).toHaveLength(1);expect(document.querySelector('.diagnostic-report')).not.toBeNull()
    if(reason==='cached')shown.value=false
    if(reason==='pagehide')win.dispatchEvent(new win.Event('pagehide'))
    if(reason==='service')state.config.service='openai'
    if(reason==='unmount')app.unmount()
    await drain();expect(document.querySelector('[data-diagnostic-details]')).toBeNull();expect(document.querySelector('.diagnostic-report')).toBeNull()
    for(const [type,listener]of documentOwners)expect(removeDocument).toHaveBeenCalledWith(type,listener,true)
    for(const [type,listener]of windowOwners)expect(removeWindow).toHaveBeenCalledWith(type,listener)
    if(reason==='cached'){shown.value=true;await drain();expect(document.querySelector('[data-diagnostic-details]')).toBeNull()}
  })
  it('权威计数同步保留真实鉴权诊断与报告预览，并继续允许打开当前服务设置',async()=>{
    await mount()
    const sender={id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0}
    runtimeEvent({type:'fullPageTranslationState',isTranslated:true,toolbarStatus:'error',documentToken:'popup-fixture-document',diagnostic:{code:'authentication'}},sender);await drain()
    await openDiagnosticDetails();const previewButton=document.querySelector('[data-diagnostic-preview]')!
    eventOf(previewButton)();await drain()
    const preview=document.querySelector('.diagnostic-report pre')!,before=preview.textContent
    expect(before).toContain('authentication');expect(document.querySelector('[data-diagnostic-code="authentication"]')).not.toBeNull()
    subscribe(normalizeConfig({...config,count:config.count+1}));await drain()
    expect(state.config.count).toBe(config.count+1)
    expect(document.querySelector('[data-diagnostic-code="authentication"]')).not.toBeNull()
    expect(document.querySelector('.diagnostic-report pre')).toBe(preview);expect(document.querySelector('.diagnostic-report pre')!.textContent).toBe(before)
    const repair=document.querySelector('[data-diagnostic-primary][data-diagnostic-action="services"]')!
    eventOf(repair)();await drain()
    expect(createTab).toHaveBeenCalledWith({url:expect.stringContaining('options.html?service=google')});expect(close).toHaveBeenCalledOnce()
  })
  it('普通划词 More Settings 复用当前来源，只携带 returnTabId 和目标 section',async()=>{
    await mount();await openFeature('selection');const sourceQueries=getTab.mock.calls.length,sourceGets=getSourceTab.mock.calls.length
    await eventOf(document.querySelector('.drawer-settings-link')!)();await drain()
    expect(createTab).toHaveBeenCalledOnce();const url=new URL(createTab.mock.calls[0][0].url)
    expect(url.hash).toBe('#settings-selection');expect([...url.searchParams.entries()]).toEqual([['returnTabId','7']])
    expect(openOptions).not.toHaveBeenCalled();expect(close).toHaveBeenCalledOnce();expect(commands()).toHaveLength(0);expect(requestAccess).not.toHaveBeenCalled()
    expect(getTab).toHaveBeenCalledTimes(sourceQueries);expect(getSourceTab).toHaveBeenCalledTimes(sourceGets)
  })
  it('普通划词从固定 source 打开，不把其他活动 tab 当作返回来源',async()=>{
    win.location.search='?sourceTabId=7';getTab.mockResolvedValue([{id:99,windowId:3,url:'https://other.example/'}]);await mount();await openFeature('selection')
    await eventOf(document.querySelector('.drawer-settings-link')!)();await drain()
    expect(createTab).toHaveBeenCalledOnce();const url=new URL(createTab.mock.calls[0][0].url)
    expect(url.hash).toBe('#settings-selection');expect([...url.searchParams.entries()]).toEqual([['returnTabId','7']]);expect(getTab).not.toHaveBeenCalled();expect(getSourceTab).toHaveBeenCalledWith(7)
    expect(openOptions).not.toHaveBeenCalled();expect(close).toHaveBeenCalledOnce();expect(commands()).toHaveLength(0)
  })
  it('普通划词没有来源仍可打开设置，不伪造 returnTabId 或修复参数',async()=>{
    getTab.mockResolvedValue([]);await mount();await openFeature('selection');expect(state.currentTabId).toBeNull()
    await eventOf(document.querySelector('.drawer-settings-link')!)();await drain()
    expect(createTab).toHaveBeenCalledOnce();const url=new URL(createTab.mock.calls[0][0].url)
    expect(url.hash).toBe('#settings-selection');expect([...url.searchParams.entries()]).toEqual([])
    expect(openOptions).not.toHaveBeenCalled();expect(close).toHaveBeenCalledOnce();expect(commands()).toHaveLength(0)
  })
  it.each(['drawer','cached','pagehide','unmount'] as const)('普通划词旧 More Settings 回调在 %s 后不能借用新会话',async reason=>{
    await mount();await openFeature('selection');const stale=eventOf(document.querySelector('.drawer-settings-link')!)
    if(reason==='drawer'){eventOf(document.querySelector('.drawer-header > button')!)();await drain();await openFeature('selection')}
    if(reason==='cached'){shown.value=false;await drain();shown.value=true;await drain();await openFeature('selection')}
    if(reason==='pagehide')win.dispatchEvent(new win.Event('pagehide'))
    if(reason==='unmount')app.unmount()
    await drain();await stale();await drain();expect(createTab).not.toHaveBeenCalled();expect(openOptions).not.toHaveBeenCalled();expect(close).not.toHaveBeenCalled()
    if(reason==='drawer'||reason==='cached'){
      await eventOf(document.querySelector('.drawer-settings-link')!)();await drain();expect(createTab).toHaveBeenCalledOnce();expect(new URL(createTab.mock.calls[0][0].url).searchParams.get('returnTabId')).toBe('7');expect(close).toHaveBeenCalledOnce()
    }
  })
  it('普通划词打开失败保留可恢复错误，迟到成功不能关闭重新激活的 Popup',async()=>{
    await mount();await openFeature('selection');createTab.mockRejectedValueOnce(new Error('fixture-open-failure'))
    await eventOf(document.querySelector('.drawer-settings-link')!)();await drain()
    expect(state.noticeType).toBe('error');expect(close).not.toHaveBeenCalled();expect(state.drawerVisible).toBe(true);expect(createTab).toHaveBeenCalledOnce()
    const reply=deferred();createTab.mockReturnValueOnce(reply.promise);const cached=eventOf(document.querySelector('.drawer-settings-link')!),pending=cached();await drain()
    expect(createTab).toHaveBeenCalledTimes(2);shown.value=false;await drain();shown.value=true;await drain();reply.resolve({id:8});await pending;await cached();await drain()
    expect(createTab).toHaveBeenCalledTimes(2);expect(close).not.toHaveBeenCalled();expect(state.notice).toBe('')
    await openFeature('selection');await eventOf(document.querySelector('.drawer-settings-link')!)();await drain()
    expect(createTab).toHaveBeenCalledTimes(3);expect(new URL(createTab.mock.calls[2][0].url).hash).toBe('#settings-selection');expect(close).toHaveBeenCalledOnce();expect(commands()).toHaveLength(0)
  })
  it('无正文诊断直达适配目标并携带固定来源，普通网站导航不附加来源且服务参数不丢失',async()=>{
    win.location.search='?sourceTabId=7';getTab.mockResolvedValue([{id:99,url:'https://other.example/'}]);await mount()
    runtimeEvent({type:'fullPageTranslationState',isTranslated:true,toolbarStatus:'error',documentToken:'popup-fixture-document',diagnostic:{code:'no-content'}},{id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0});await waitForAsyncSelector('.fluentread-diagnostic')
    expectCollapsedDiagnostic();await openDiagnosticDetails();const inspect=document.querySelector('[data-diagnostic-primary][data-diagnostic-action="site-settings"]')!;await eventOf(inspect)();await drain()
    let url=new URL(createTab.mock.calls.at(-1)![0].url);expect(url.hash).toBe('#settings-sites');expect(url.searchParams.get('target')).toBe('adaptation');expect(url.searchParams.get('returnTabId')).toBe('7');expect(url.searchParams.has('service')).toBe(false);expect(getTab).not.toHaveBeenCalled()
    createTab.mockClear();await state.openOptions('settings-sites','adaptation');url=new URL(createTab.mock.calls[0][0].url);expect(url.searchParams.get('target')).toBe('adaptation');expect(url.searchParams.has('returnTabId')).toBe(false)
    createTab.mockClear();await state.openOptions('settings-services','connections','openai');url=new URL(createTab.mock.calls[0][0].url);expect(url.searchParams.get('service')).toBe('openai');expect(url.searchParams.get('target')).toBe('connections');expect(url.searchParams.get('returnTabId')).toBe('7')
  })
  it.each(['nested','hidden','independent'] as const)('诊断状态入口在%s网站模块布局下仍唯一归属翻译区，保留既有模块顺序',async layout=>{
    if(layout==='hidden')config.interfaceVisibility.popupSiteRule=false
    if(layout==='independent')config.popupModuleOrder=['siteRule','translation','quickFeatures','footer']
    await mount();runtimeEvent({type:'fullPageTranslationState',isTranslated:true,toolbarStatus:'error',documentToken:'popup-fixture-document',diagnostic:{code:'authentication'}},{id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0});await waitForAsyncSelector('.fluentread-diagnostic')
    const translation=document.querySelector('[data-popup-module="translation"]')!,meta=translation.querySelector('.translation-meta')!,notice=document.querySelector('.fluentread-diagnostic')!
    const tools=meta.querySelector('.translation-tools')!,mode=button('popup-display-mode'),action=translation.querySelector('.translate-action')!
    expect(document.querySelectorAll('.fluentread-diagnostic')).toHaveLength(1);expect(notice.parentElement).toBe(action);expect(meta.contains(notice)).toBe(false);expect(mode.closest('.translation-tools')).toBe(tools);expect(notice.closest('[data-popup-module="translation"]')).toBe(translation);expectCollapsedDiagnostic()
    expect(translation.querySelectorAll('[data-diagnostic-details-toggle]')).toHaveLength(1)
    const site=document.querySelector('[data-popup-module="siteRule"]')
    if(layout==='nested'){expect(site?.parentElement).toBe(meta);expect(site?.nextElementSibling).toBe(tools)}
    else if(layout==='hidden')expect(site).toBeNull()
    else {expect(site).not.toBeNull();expect(site!.closest('[data-popup-module="translation"]')).toBeNull();expect(meta.querySelector('[data-popup-module="siteRule"]')).toBeNull()}
    const expected=config.popupModuleOrder.filter(id=>layout!=='hidden'||id!=='siteRule')
    expect([...document.querySelectorAll('[data-popup-module]')].map(el=>el.getAttribute('data-popup-module'))).toEqual(expected)
    expect(document.querySelector('.popup-shell')!.getAttribute('data-popup-module-order')).toBe(config.popupModuleOrder.join(','))
  })
  it('隐藏当前网站栏目与全部行内工具按钮时不渲染残留的 .translation-meta 行，并支持单独隐藏工具按钮',async()=>{
    config.interfaceVisibility.popupSiteRule=false
    config.popupInlineToolVisibility={highlight:false,pageFont:false,displayMode:false}
    await mount()
    expect(document.querySelector('.translation-meta')).toBeNull()
    expect(document.querySelector('.popup-shell')!.getAttribute('data-popup-inline-tools')).toBe('')
    state.config.popupInlineToolVisibility={highlight:false,pageFont:true,displayMode:false}
    await drain()
    const meta=document.querySelector('.translation-meta')!
    expect(meta.classList.contains('is-tools-only')).toBe(true)
    expect(document.querySelector('[data-testid="popup-information-highlight"]')).toBeNull()
    expect(document.querySelector('[data-testid="page-font-entry"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="popup-display-mode"]')).toBeNull()
    expect(document.querySelector('.popup-shell')!.getAttribute('data-popup-inline-tools')).toBe('pageFont')
  })
  it.each(['authentication','model-configuration','configuration'])('%s修复后明确重试恢复旧会话再翻译，不改变主按钮正常恢复语义',async code=>{
    await mount();runtimeEvent({type:'fullPageTranslationState',isTranslated:true,toolbarStatus:'error',documentToken:'popup-fixture-document',diagnostic:{code}},{id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0});await drain()
    expect(button('page-translation').getAttribute('aria-pressed')).toBe('true');expect(commands()).toHaveLength(0)
    await openDiagnosticDetails();const retry=document.querySelector('.diagnostic-actions [data-diagnostic-action="retry"]')!;await eventOf(retry)();await drain()
    expect(commands().map(call=>[call[0],call[1].action])).toEqual([[7,'restore'],[7,'fullPage']]);expect(button('page-translation').getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('.fluentread-diagnostic')).toBeNull();await eventOf(button('page-translation'))();await drain();expect(commands().at(-1)![1].action).toBe('restore')
  })
  it('正常状态不显示额外提示行，翻译中在按钮内反馈进度',async()=>{
    await mount()
    const sender={id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0}
    for(const locale of ['zh-CN','en-US','ja-JP','ko-KR','fr-FR','ru-RU','es-ES']){
      state.config.uiLanguage=locale;await drain()
      for(const toolbarStatus of ['idle','translating','translated']as const){
        runtimeEvent({type:'fullPageTranslationState',isTranslated:toolbarStatus!=='idle',toolbarStatus,documentToken:'popup-fixture-document'},sender);await drain()
        expect(document.querySelector('.first-use-hint')).toBeNull()
        expect(button('page-translation').getAttribute('aria-busy')).toBe(String(toolbarStatus==='translating'))
        expect(Boolean(button('page-translation').querySelector('.spinner'))).toBe(toolbarStatus==='translating')
      }
    }
  })
  it.each(['service','key','endpoint'] as const)('真实%s配置变更使旧诊断和报告预览失效',async change=>{
    config.service='openai';config.apiKeys.openai=['fixture-key-before'];config.token.openai='fixture-key-before';await mount()
    const sender={id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0}
    runtimeEvent({type:'fullPageTranslationState',isTranslated:true,toolbarStatus:'error',documentToken:'popup-fixture-document',diagnostic:{code:'authentication'}},sender);await drain()
    await openDiagnosticDetails();const preview=document.querySelector('[data-diagnostic-preview]')!
    eventOf(preview)();await drain();expect(document.querySelector('.diagnostic-report pre')).not.toBeNull()
    if(change==='service'){config.service='bing';subscribe(config)}
    if(change==='key'){config.apiKeys.openai=['fixture-key-after'];config.token.openai='fixture-key-after';subscribe(config)}
    if(change==='endpoint'){config.proxy.openai='https://changed-endpoint.example/v1';subscribe(config)}
    await drain();expect(document.querySelector('.fluentread-diagnostic')).toBeNull();expect(document.querySelector('.diagnostic-report pre')).toBeNull()
    expect(document.body.textContent).not.toMatch(/fixture-key-before|fixture-key-after|changed-endpoint/)
  })
  it.each([
    {surface:'toolbar',loading:'no-receiver'}, {surface:'toolbar',loading:'old-token'},
    {surface:'embedded',loading:'no-receiver'}, {surface:'embedded',loading:'old-token'},
  ])('$surface 同URL刷新在loading为$loading时通过complete重新握手接收新文档结果',async({surface,loading})=>{
    if(surface==='embedded')win.location.search='?sourceTabId=7'
    await mount()
    const sender={id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0}
    if(loading==='no-receiver')send.mockRejectedValueOnce(Error('Could not establish connection. Receiving end does not exist.'))
    else send.mockResolvedValueOnce({status:'success',isTranslated:false,toolbarStatus:'idle',documentToken:'popup-fixture-document'})
    tabEvent('onUpdated',7,{status:'loading'},{id:7,windowId:3,active:true});await drain()
    const result={type:'fullPageTranslationState',isTranslated:true,toolbarStatus:'error',documentToken:'refreshed-document',diagnostic:{code:'authentication'}}
    runtimeEvent(result,sender);await drain();expect(button('page-translation').getAttribute('aria-pressed')).toBe('false');expect(document.querySelector('.fluentread-diagnostic')).toBeNull()
    send.mockImplementation(async(_id,message)=>message.type==='getFullPageTranslationState'?{status:'success',isTranslated:false,toolbarStatus:'idle',documentToken:'refreshed-document'}:{status:'success',isTranslated:message.action==='fullPage',documentToken:'refreshed-document'})
    tabEvent('onUpdated',7,{status:'complete'},{id:7,windowId:3,active:true});await drain()
    runtimeEvent({...result,documentToken:'popup-fixture-document'},sender);await drain();expect(document.querySelector('.fluentread-diagnostic')).toBeNull()
    runtimeEvent(result,sender);await waitForAsyncSelector('[data-diagnostic-code="authentication"]')
    expect(button('page-translation').getAttribute('aria-pressed')).toBe('true');expect(document.querySelector('[data-diagnostic-code="authentication"]')).not.toBeNull();expect(commands()).toHaveLength(0)
    expect(send.mock.calls.filter(call=>call[1].type==='getFullPageTranslationState')).toHaveLength(5)
  })
  it('complete时接收端尚未就绪，未知新令牌广播只触发当前文档只读握手后显示真实结果',async()=>{
    win.location.search='?sourceTabId=7';await mount()
    for(const status of ['loading','complete']){send.mockRejectedValueOnce(Error('Receiving end does not exist'));tabEvent('onUpdated',7,{status},{id:7,windowId:3,active:true});await drain()}
    const snapshot={status:'success',isTranslated:true,toolbarStatus:'translated',documentToken:'late-ready-document'}
    send.mockResolvedValueOnce(snapshot)
    const sender={id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0}
    runtimeEvent({type:'fullPageTranslationState',isTranslated:true,toolbarStatus:'translating',documentToken:'late-ready-document'},sender);await drain()
    expect(button('page-translation').getAttribute('aria-pressed')).toBe('true');expect(document.querySelector('.first-use-hint')).toBeNull()
    expect(commands()).toHaveLength(0);expect(send).toHaveBeenLastCalledWith(7,{type:'getFullPageTranslationState'},{frameId:0})
  })
  it('局部等待期间锁定实际按钮，连续旧事件只发送一次并只关闭一次',async()=>{
    await mount();const query=deferred<Array<{id:number;url:string}>>();getTab.mockReturnValueOnce(query.promise);const click=eventOf(button('section-translation')),pending=click();await click();await settle();expect(button('page-translation').hasAttribute('disabled')).toBe(true);query.resolve([{id:7,url:'https://example.com/a'}]);await pending;expect(commands()).toHaveLength(1);expect(close).toHaveBeenCalledOnce()
  })
  it.each(['off','site','hide','cached','unmount'])('%s 使等待查询的页面/局部操作失效，不发消息或关闭',async reason=>{
    await mount();const query=deferred<Array<{id:number;url:string}>>();getTab.mockReturnValueOnce(query.promise);const pending=eventOf(button('section-translation'))();if(reason==='off')state.config.on=false;if(reason==='site')state.config.disabledExtensionDomains=['example.com'];if(reason==='hide')win.dispatchEvent(new win.Event('pagehide'));if(reason==='cached')shown.value=false;if(reason==='unmount')app.unmount();await settle();query.resolve([{id:7,url:'https://example.com/a'}]);await pending;await settle();expect(commands()).toHaveLength(0);expect(close).not.toHaveBeenCalled()
  })
  it('旧翻译按钮在状态切换、再次恢复后仍不能借用新的意图',async()=>{
    await mount();const old=eventOf(button('page-translation'));await old();await settle();await old();expect(commands()).toHaveLength(1);await eventOf(button('page-translation'))();await settle();await old();expect(commands().map(call=>call[1].action)).toEqual(['fullPage','restore'])
  })
  it('活动标签页切换后不把旧页面的恢复操作发送给新页面',async()=>{
    send.mockResolvedValueOnce({isTranslated:true});await mount();getTab.mockResolvedValue([{id:8,url:'https://example.net/b'}]);send.mockResolvedValueOnce({isTranslated:false});await eventOf(button('page-translation'))();await drain();expect(commands()).toHaveLength(0);expect(state.currentSiteDomain).toBe('example.net');expect(button('page-translation').getAttribute('aria-pressed')).toBe('false')
  })
  it('子组件缓存的旧站点按钮不通过新 props 和新父回调修改新页面',async()=>{
    await mount();const old=eventOf(document.querySelector('[data-setting="disable-extension-site"]')!);getTab.mockResolvedValue([{id:8,url:'https://example.net/b'}]);await state.hydrateCurrentSite();await drain();old();await drain();expect(state.config.disabledExtensionDomains).toEqual([]);eventOf(document.querySelector('[data-setting="disable-extension-site"]')!)();await vi.waitFor(()=>expect(state.config.disabledExtensionDomains).toEqual(['example.net']))
  })
  it('禁用优先于始终/全局自动翻译，保留偏好并用提示说明网站范围',async()=>{
    config.alwaysTranslateDomains=['example.com'];config.autoTranslate=true;config.disabledExtensionDomains=['example.com'];await mount()
    const always=document.querySelector('[data-setting="always-translate-site"]')!,disabled=document.querySelector('[data-setting="disable-extension-site"]')!
    expect(always.getAttribute('aria-checked')).toBe('false');expect(always.textContent).toContain('自动翻译已暂停');expect(always.getAttribute('title')).toContain('恢复扩展后继续自动翻译');expect(always.getAttribute('aria-description')).toContain('子域名');expect(disabled.getAttribute('title')).toContain('禁用优先于自动翻译')
    eventOf(disabled)();await vi.waitFor(()=>expect(state.config.disabledExtensionDomains).toEqual([]));await drain();expect(state.config.alwaysTranslateDomains).toEqual(['example.com']);expect(document.querySelector('[data-setting="always-translate-site"]')!.getAttribute('aria-checked')).toBe('true')
  })
  it('禁用按钮可中断在途翻译，规则保存期间锁定两个开关并在完成后不展示卡片底部提示行',async()=>{
    await mount();const reply=deferred(),commit=deferred();send.mockReturnValueOnce(reply.promise);const pending=eventOf(button('page-translation'))();await drain()
    const disabled=document.querySelector('[data-setting="disable-extension-site"]')!;expect(disabled.hasAttribute('disabled')).toBe(false);patches.mockReturnValueOnce(commit.promise);eventOf(disabled)();await vi.waitFor(()=>expect(state.pageState.busy).toBe(false));await drain()
    expect(state.pageState.busy).toBe(false);expect(state.pageState.savingRule).toBe(true);expect(document.querySelectorAll('.site-rule-saving')).toHaveLength(2);expect(state.notice).toBe('');expect(patches).toHaveBeenCalledWith(expect.objectContaining({disabledExtensionDomains:['example.com']}))
    for(const element of document.querySelectorAll('.site-rule-button')) {expect(element.hasAttribute('disabled')).toBe(true);expect(element.getAttribute('aria-busy')).toBe('true')}
    reply.resolve({status:'success',isTranslated:true});await pending;await drain();expect(state.pageTranslated).toBe(false);commit.resolve(undefined);await drain()
    expect(state.pageState.savingRule).toBe(false);expect(state.notice).toBe('');expect(document.querySelector('.notice')).toBeNull();expect(document.querySelector('[data-setting="disable-extension-site"]')?.textContent).toContain('已禁用扩展')
  })
  it('站点保存失败回读权威配置且不展示卡片底部提示行，不能声称保存或启动翻译',async()=>{
    await mount();const commit=deferred();patches.mockReturnValueOnce(commit.promise);eventOf(document.querySelector('[data-setting="always-translate-site"]')!)();await vi.waitFor(()=>expect(patches).toHaveBeenCalledOnce());await drain();expect(commands()).toHaveLength(0)
    // 配置服务失败时回读权威存储并订阅回滚，不在翻译卡片增加 .notice 行。
    subscribe({...config,alwaysTranslateDomains:[]} as Config);commit.reject(Error('write failed'));await drain()
    expect(state.pageState.savingRule).toBe(false);expect(state.config.alwaysTranslateDomains).toEqual([]);expect(state.notice).toBe('');expect(document.querySelector('.notice')).toBeNull();expect(commands()).toHaveLength(0)
  })
  it('站点保存保留同 tick 尚未由 post watcher 提交的其他用户草稿',async()=>{
    await mount();const {messages,records}=await attachPersistence()
    state.config.to='ja';state.config.display=0;state.config.alwaysTranslateDomains=['example.com'];await state.persistSiteRulePatch({alwaysTranslateDomains:['example.com']});await drain()
    expect(messages).toHaveLength(1);expect(messages[0].config).toMatchObject({to:'ja',display:0,alwaysTranslateDomains:['example.com']})
    expect(records.get('local:config')).toMatchObject({to:'ja',display:0,alwaysTranslateDomains:['example.com']});expect(state.config.to).toBe('ja');expect(state.config.alwaysTranslateDomains).toEqual(['example.com'])
  })
  it('共享 store 同步捕获草稿，旧 ACK 不覆盖等待期间的新草稿',async()=>{
    await mount();const first=deferred<void>(),second=deferred<void>(),{messages,records}=await attachPersistence([first,second])
    state.config.to='ja';state.config.display=0;state.config.alwaysTranslateDomains=['example.com'];const pending=state.persistSiteRulePatch({alwaysTranslateDomains:['example.com']})
    // 不等待微任务就修改草稿；生产 requestConfigPatch 必须已复制前一份字段值。
    state.config.to='fr';state.config.display=1;await drain()
    expect(messages).toHaveLength(1);expect(messages[0].config).toMatchObject({to:'ja',display:0,alwaysTranslateDomains:['example.com']});expect(patches).toHaveBeenCalledTimes(2)
    first.resolve();await pending;await drain()
    expect(state.config.to).toBe('fr');expect(state.config.display).toBe(1);expect(messages).toHaveLength(2);expect(messages[1].config).toMatchObject({to:'fr',display:1});expect(messages[1].config).not.toHaveProperty('alwaysTranslateDomains')
    second.resolve();await persistenceStore!.waitForConfigPersistenceQueue();await drain()
    expect(records.get('local:config')).toMatchObject({to:'fr',display:1,alwaysTranslateDomains:['example.com']});expect(state.config.alwaysTranslateDomains).toEqual(['example.com'])
  })
  it.each(['url','loading','activate','remove'])('%s 导航事件使已发出的旧翻译回复失效',async kind=>{
    await mount();const reply=deferred();send.mockImplementationOnce(()=>reply.promise);const pending=eventOf(button('page-translation'))();await drain();expect(commands()).toHaveLength(1)
    getTab.mockResolvedValue([{id:kind==='activate'||kind==='remove'?8:7,windowId:3,url:'https://example.net/b'}]);if(kind==='activate')tabEvent('onActivated',{tabId:8,windowId:3});else if(kind==='remove')tabEvent('onRemoved',7);else tabEvent('onUpdated',7,kind==='url'?{url:'https://example.net/b'}:{status:'loading'},{id:7,windowId:3,active:true})
    await drain();reply.resolve({status:'success',isTranslated:true});await pending;await drain();expect(state.currentSiteDomain).toBe('example.net');expect(button('page-translation').getAttribute('aria-pressed')).toBe('false');expect(close).not.toHaveBeenCalled()
  })
  it('状态查询途中连续导航仍取最后页面，完成时重新握手，标题和其它窗口事件不查询',async()=>{
    await mount();const first=deferred<Array<{id:number;windowId:number;url:string}>>();getTab.mockReturnValueOnce(first.promise);tabEvent('onUpdated',7,{status:'loading'},{id:7,windowId:3,active:true});getTab.mockResolvedValue([{id:7,windowId:3,url:'https://example.net/c'}]);tabEvent('onUpdated',7,{url:'https://example.net/c'},{id:7,windowId:3,active:true});await drain();first.resolve([{id:7,windowId:3,url:'https://example.com/b'}]);await drain();expect(state.currentSiteDomain).toBe('example.net')
    const queries=getTab.mock.calls.length;tabEvent('onUpdated',7,{title:'new title'},{id:7,windowId:3,active:true});tabEvent('onUpdated',9,{status:'complete'},{id:9,windowId:4,active:true});tabEvent('onUpdated',9,{status:'loading'},{id:9,windowId:4,active:true});tabEvent('onActivated',{tabId:9,windowId:4});tabEvent('onRemoved',9);await drain();expect(getTab).toHaveBeenCalledTimes(queries)
    const stateReads=send.mock.calls.filter(call=>call[1].type==='getFullPageTranslationState').length;tabEvent('onUpdated',7,{status:'complete'},{id:7,windowId:3,active:true});await drain();expect(send.mock.calls.filter(call=>call[1].type==='getFullPageTranslationState')).toHaveLength(stateReads+1)
    const afterCompleteQueries=getTab.mock.calls.length;shown.value=false;await drain();tabEvent('onUpdated',7,{status:'loading'},{id:7,windowId:3,active:true});tabEvent('onUpdated',7,{status:'complete'},{id:7,windowId:3,active:true});expect(getTab).toHaveBeenCalledTimes(afterCompleteQueries);app.unmount();expect(Object.values(tabEvents).map(set=>set.size)).toEqual([0,0,0])
  })
  it('抽屉关闭再打开、字段改回及暂停后旧控件均不能借用新会话',async()=>{
    await mount();await openFeature('hover');const hover=eventOf(button('hover-enable')),oldClose=eventOf(document.querySelector('.drawer-header > button')!);const initial=state.config.hotkey;state.config.hotkey='Shift';state.config.hotkey=initial;await drain();hover();expect(state.config.hotkey).toBe(initial)
    eventOf(document.querySelector('.drawer-header > button')!)();await drain();eventOf(document.querySelector('[data-popup-quick-feature="hover"]')!)();await drain();oldClose();expect(state.drawerVisible).toBe(true);eventOf(button('hover-enable'))();await drain();expect(state.config.hotkey).toBe('none');const disabledHover=eventOf(button('hover-enable'));state.config.on=false;state.config.on=true;await drain();disabledHover();expect(state.drawerVisible).toBe(false);expect(state.config.hotkey).toBe('none')
  })
  it('右下角模式图标直接双向切换并保存共享偏好，不触发页面重译或打开抽屉',async()=>{
    config.service='bing';config.display=1;localized=true;await mount();const {messages,records}=await attachPersistence()
    const toggle=()=>button('popup-display-mode'),meta=document.querySelector('.translation-meta')!
    expect(meta.contains(toggle())).toBe(true);expect(toggle().getAttribute('aria-label')).toBe('只显示译文');expect(toggle().hasAttribute('disabled')).toBe(false)
    eventOf(toggle())();await drain();await persistenceStore!.waitForConfigPersistenceQueue();await drain()
    expect(state.config.display).toBe(0);expect(records.get('local:config')).toMatchObject({display:0});expect(messages.at(-1)!.config).toEqual({display:0});expect(toggle().getAttribute('aria-label')).toBe('显示原文和译文')
    eventOf(toggle())();await drain();await persistenceStore!.waitForConfigPersistenceQueue();await drain()
    expect(state.config.display).toBe(1);expect(records.get('local:config')).toMatchObject({display:1});expect(toggle().getAttribute('aria-label')).toBe('只显示译文')
    expect(commands()).toHaveLength(0);expect(state.drawerVisible).toBe(false);expect(close).not.toHaveBeenCalled()
  })
  it('Google 服务支持在双语与仅译文之间直接双向切换',async()=>{
    config.display=1;localized=true;await mount();const toggle=()=>button('popup-display-mode')
    expect(toggle().hasAttribute('disabled')).toBe(false);expect(toggle().getAttribute('aria-description')).toBeNull();expect(toggle().getAttribute('aria-label')).toBe('只显示译文')
    eventOf(toggle())();await drain();expect(state.config.display).toBe(0);expect(toggle().hasAttribute('disabled')).toBe(false);expect(toggle().getAttribute('aria-label')).toBe('显示原文和译文')
    eventOf(toggle())();await drain();expect(state.config.display).toBe(1);expect(toggle().hasAttribute('disabled')).toBe(false);expect(toggle().getAttribute('aria-label')).toBe('只显示译文')
  })
  it.each(['display','service','paused','cached','pagehide','unmount'] as const)('%s 变化后缓存的模式按钮回调失效，不借用新会话',async reason=>{
    config.service='bing';config.display=1;await mount();const stale=eventOf(button('popup-display-mode'))
    if(reason==='display'){state.config.display=0;state.config.display=1}
    if(reason==='service'){state.config.service='google';state.config.service='bing'}
    if(reason==='paused'){state.config.on=false;state.config.on=true}
    if(reason==='cached'){shown.value=false;await drain();shown.value=true}
    if(reason==='pagehide')win.dispatchEvent(new win.Event('pagehide'))
    if(reason==='unmount')app.unmount()
    await drain();const saves=patches.mock.calls.length;stale();await drain();expect(state.config.display).toBe(1);expect(patches).toHaveBeenCalledTimes(saves)
    if(reason!=='pagehide'&&reason!=='unmount'){eventOf(button('popup-display-mode'))();await drain();expect(state.config.display).toBe(0)}
  })
  it.each(['pagehide','unmount'] as const)('%s 捕获模式切换的同 tick 草稿，并在前一 ACK 未完成时同步交接最终偏好',async reason=>{
    config.service='bing';config.display=1;await mount();const first=deferred<void>(),{messages,batches,records}=await attachPersistence([first])
    state.config.to='ja';await drain();expect(messages).toHaveLength(1);expect(messages[0].config).toEqual({to:'ja'});expect(records.get('local:config')).toMatchObject({display:1})
    // 真实 click 后不让 post watcher 先运行；退出函数必须捕获刚改动的显示偏好。
    eventOf(button('popup-display-mode'))();expect(state.config.display).toBe(0)
    if(reason==='pagehide')win.dispatchEvent(new win.Event('pagehide'));else app.unmount()
    expect(batches).toHaveLength(1);expect(batches[0].patches.map(patch=>patch.config)).toEqual([{to:'ja'},{display:0}]);expect(records.get('local:config')).toMatchObject({to:'ja',display:0})
    // Firefox 的 pagehide + unmount 不重复交接，迟到 ACK 也不能恢复旧显示模式。
    app.unmount();await drain();expect(batches).toHaveLength(1);first.resolve();await persistenceStore!.waitForConfigPersistenceQueue();await drain()
    expect(records.get('local:config')).toMatchObject({to:'ja',display:0})
  })
  it('外观抽屉支持 Google 仅译文切换，并阻止旧服务和旧划词模式按钮',async()=>{
    config.display=0;config.popupQuickFeatureVisibility.appearance=true;config.selectionTranslatorMode='bilingual';config.disableSelectionTranslator=false;await mount();await openFeature('appearance');const translated=()=>document.querySelector('[aria-label="翻译模式"] button')!;expect(translated().getAttribute('aria-pressed')).toBe('true');expect(translated().hasAttribute('disabled')).toBe(false);state.config.display=1;await drain();const stale=eventOf(translated());state.config.service='bing';state.config.service='google';await drain();stale();expect(state.config.display).toBe(1);eventOf(translated())();expect(state.config.display).toBe(0)
    eventOf(document.querySelector('[data-popup-quick-feature="selection"]')!)();await drain();const mode=eventOf(document.querySelector('.chips.two button')!);eventOf(button('selection-enable'))();await drain();mode();expect(state.config.selectionTranslatorMode).toBe('disabled');expect(state.config.disableSelectionTranslator).toBe(true);eventOf(button('selection-enable'))();await drain();expect(state.config.selectionTranslatorMode).toBe(state.config.selectionTranslatorModeBeforeDisable)
  })
  it('图片抽屉复验平台能力，旧能力回调失效，恢复后新按钮生效',async()=>{
    config.selectionAreaEnabled=false;await mount();await openFeature('image');const area=eventOf(document.querySelector('[aria-label="启用或关闭圈选翻译"]')!),caps=fixture.capabilities;caps.areaTranslation=false;caps.areaTranslation=true;await drain();area();expect(state.config.selectionAreaEnabled).toBe(false);eventOf(document.querySelector('[aria-label="启用或关闭圈选翻译"]')!)();expect(state.config.selectionAreaEnabled).toBe(true)
  })
  it('缓存清理独占请求；失活旧回复不能释放重新激活后的新请求',async()=>{
    await mount();const first=deferred(),second=deferred();runtimeSend.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);const cached=eventOf(document.querySelector('footer button')!),pending=cached();await cached();expect(runtimeSend).toHaveBeenCalledOnce();expect(document.querySelector('footer button')!.hasAttribute('disabled')).toBe(true);shown.value=false;await drain();shown.value=true;await drain();cached();expect(runtimeSend).toHaveBeenCalledOnce();const newer=eventOf(document.querySelector('footer button')!)();expect(runtimeSend).toHaveBeenCalledTimes(2);first.resolve({success:true});await pending;await drain();expect(state.clearingCache).toBe(true);expect(state.notice).toBe('');second.resolve({success:true});await newer;expect(state.clearingCache).toBe(false);expect(state.notice).toBe('');expect(document.querySelector('.notice')).toBeNull()
  })
  it('缓存失败与暂停均有确定结束状态，不展示卡片底部提示行',async()=>{
    await mount();const error=vi.spyOn(console,'error').mockImplementation(()=>{});runtimeSend.mockResolvedValueOnce({success:false,error:'fixture'});await eventOf(document.querySelector('footer button')!)();expect(error).toHaveBeenCalledOnce();expect(state.notice).toBe('');expect(document.querySelector('.notice')).toBeNull();expect(state.clearingCache).toBe(false);const reply=deferred();runtimeSend.mockReturnValueOnce(reply.promise);const pending=eventOf(document.querySelector('footer button')!)();state.config.on=false;reply.resolve({success:true});await pending;expect(state.clearingCache).toBe(false);expect(state.notice).toBe('');expect(document.querySelector('.notice')).toBeNull();error.mockRestore()
  })
  it.each(['success','failure'] as const)('[cache-recovery] 超时恢复按钮，旧%s回复不覆盖重试且不记录异常',async outcome=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});localized=true;await mount()
    const error=vi.spyOn(console,'error').mockImplementation(()=>{}),first=deferred(),second=deferred()
    runtimeSend.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const pending=eventOf(document.querySelector('footer button')!)()
    await vi.advanceTimersByTimeAsync(14999);expect(state.clearingCache).toBe(true)
    await vi.advanceTimersByTimeAsync(1);await drain()
    try{
      expect(state.clearingCache).toBe(false);expect(state.notice).toBe('');expect(document.querySelector('.notice')).toBeNull();expect(error).not.toHaveBeenCalled()
      const newer=eventOf(document.querySelector('footer button')!)();expect(state.clearingCache).toBe(true)
      if(outcome==='success')first.resolve({success:true});else first.reject(new Error('late fixture'))
      await pending;await drain();expect(state.clearingCache).toBe(true);expect(state.notice).toBe('')
      second.resolve({success:true});await newer;expect(state.clearingCache).toBe(false);expect(state.notice).toBe('');expect(document.querySelector('.notice')).toBeNull();expect(error).not.toHaveBeenCalled()
    }finally{error.mockRestore()}
  })
  it('[cache-recovery] 已清后台而页面同步未完成时恢复按钮且不展示卡片底部提示行',async()=>{
    localized=true;await mount();runtimeSend.mockResolvedValueOnce({success:true,invalidationPending:true})
    await eventOf(document.querySelector('footer button')!)();expect(state.clearingCache).toBe(false)
    expect(state.notice).toBe('');expect(document.querySelector('.notice')).toBeNull()
  })
  it.each(['cached','pagehide','unmount'] as const)('[cache-recovery] %s 立即结束旧清理等待和计时器，迟到错误不影响新会话',async reason=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});await mount()
    const error=vi.spyOn(console,'error').mockImplementation(()=>{}),first=deferred(),second=deferred()
    const schedules=vi.spyOn(globalThis,'setTimeout'),releases=vi.spyOn(globalThis,'clearTimeout')
    runtimeSend.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    try{
      const pending=eventOf(document.querySelector('footer button')!)();await drain()
      const timers=schedules.mock.results.filter((_,index)=>schedules.mock.calls[index][1]===15000);expect(timers).toHaveLength(1)
      const cacheTimer=timers[0].value
      if(reason==='cached')shown.value=false;else if(reason==='pagehide')win.dispatchEvent(new win.Event('pagehide'));else app.unmount()
      await drain();expect(releases).toHaveBeenCalledWith(cacheTimer);await pending
      if(reason==='cached'){shown.value=true;await drain()}else if(reason==='pagehide'){win.dispatchEvent(new win.Event('pageshow'));await drain()}
      const newer=reason==='unmount'?undefined:eventOf(document.querySelector('footer button')!)()
      first.reject(new Error('late closed fixture'));await drain();expect(error).not.toHaveBeenCalled()
      if(reason!=='unmount'){
        expect(state.clearingCache).toBe(true);expect(state.notice).toBe('')
        second.resolve({success:true});await newer;expect(state.clearingCache).toBe(false);expect(state.notice).toBe('');expect(document.querySelector('.notice')).toBeNull()
      }
    }finally{error.mockRestore();schedules.mockRestore();releases.mockRestore()}
  })
  it('[cache-feedback] 快速清理补足最小旋转节拍、去重期间重复点击并展示完成态后自动复位',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});localized=true;await mount()
    runtimeSend.mockResolvedValue({success:true})
    const btn=()=>document.querySelector<HTMLButtonElement>('[data-testid="popup-clear-cache"]')!
    const liveStatus=()=>document.querySelector('[data-testid="popup-cache-status"]')!
    expect(btn().getAttribute('data-cache-state')).toBe('idle')
    expect(btn().getAttribute('data-i18n-ignore')).not.toBeNull()
    expect(btn().textContent?.trim()).toBe('清除缓存')
    await eventOf(btn())();await drain()
    expect(state.clearingCache).toBe(false)
    expect(btn().getAttribute('data-cache-state')).toBe('clearing')
    expect(btn().hasAttribute('disabled')).toBe(true)
    expect(btn().getAttribute('aria-busy')).toBe('true')
    expect(btn().querySelector('.cache-clear-spinner')).not.toBeNull()
    expect(btn().textContent?.trim()).toBe('清理中…')
    expect(liveStatus().textContent).toBe('')
    await eventOf(btn())();await drain()
    expect(runtimeSend).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(319);await drain()
    expect(btn().getAttribute('data-cache-state')).toBe('clearing')
    await vi.advanceTimersByTimeAsync(1);await drain()
    expect(btn().getAttribute('data-cache-state')).toBe('cleared')
    expect(btn().hasAttribute('disabled')).toBe(false)
    expect(btn().getAttribute('aria-busy')).toBe('false')
    expect(btn().querySelector('.cache-clear-icon.is-check')).not.toBeNull()
    expect(btn().textContent?.trim()).toBe('已清除')
    expect(btn().getAttribute('title')).toBe('翻译缓存已清空')
    expect(liveStatus().textContent).toBe('翻译缓存已清空')
    // 停留期内再次点击取消旧复位定时器并立即开始新一轮清理
    await vi.advanceTimersByTimeAsync(1000);await drain()
    await eventOf(btn())();await drain()
    expect(runtimeSend).toHaveBeenCalledTimes(2)
    expect(btn().getAttribute('data-cache-state')).toBe('clearing')
    await vi.advanceTimersByTimeAsync(320);await drain()
    expect(btn().getAttribute('data-cache-state')).toBe('cleared')
    await vi.advanceTimersByTimeAsync(2199);await drain()
    expect(btn().getAttribute('data-cache-state')).toBe('cleared')
    await vi.advanceTimersByTimeAsync(1);await drain()
    expect(btn().getAttribute('data-cache-state')).toBe('idle')
    expect(btn().textContent?.trim()).toBe('清除缓存')
    expect(liveStatus().textContent).toBe('')
  })
  it.each(['config','media'] as const)('[cache-feedback] 减少动效（%s）跳过最小旋转延迟直接显示完成态',async source=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});localized=true
    if(source==='config')config.animations=false
    else win.matchMedia=(query:string)=>query.includes('prefers-reduced-motion')?{matches:true,onchange:null}:fixture.darkMode
    await mount();runtimeSend.mockResolvedValueOnce({success:true})
    const btn=()=>document.querySelector<HTMLButtonElement>('[data-testid="popup-clear-cache"]')!
    await eventOf(btn())();await drain()
    expect(btn().getAttribute('data-cache-state')).toBe('cleared')
    expect(btn().textContent?.trim()).toBe('已清除')
    await vi.advanceTimersByTimeAsync(2200);await drain()
    expect(btn().getAttribute('data-cache-state')).toBe('idle')
  })
  it('[cache-feedback] 部分页面同步未完成时显示 cleared-pending 并在 3000ms 后复位',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});localized=true;await mount()
    runtimeSend.mockResolvedValueOnce({success:true,invalidationPending:true})
    const btn=()=>document.querySelector<HTMLButtonElement>('[data-testid="popup-clear-cache"]')!
    await eventOf(btn())();await vi.advanceTimersByTimeAsync(320);await drain()
    expect(btn().getAttribute('data-cache-state')).toBe('cleared-pending')
    expect(btn().textContent?.trim()).toBe('已清除')
    expect(btn().getAttribute('title')).toBe('后台缓存已清除，部分页面仍在同步')
    expect(document.querySelector('[data-testid="popup-cache-status"]')?.textContent).toBe('后台缓存已清除，部分页面仍在同步')
    await vi.advanceTimersByTimeAsync(2999);await drain()
    expect(btn().getAttribute('data-cache-state')).toBe('cleared-pending')
    await vi.advanceTimersByTimeAsync(1);await drain()
    expect(btn().getAttribute('data-cache-state')).toBe('idle')
  })
  it('[cache-feedback] 失败与超时 0ms 呈现原位提示且可立即重试，未重试时 4000ms 复位',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});localized=true;await mount()
    const error=vi.spyOn(console,'error').mockImplementation(()=>{})
    const btn=()=>document.querySelector<HTMLButtonElement>('[data-testid="popup-clear-cache"]')!
    try{
      runtimeSend.mockResolvedValueOnce({success:false,error:'fixture'})
      await eventOf(btn())();await drain()
      expect(btn().getAttribute('data-cache-state')).toBe('error')
      expect(btn().hasAttribute('disabled')).toBe(false)
      expect(btn().textContent?.trim()).toBe('清理失败')
      expect(btn().getAttribute('title')).toBe('缓存清理失败，请点击“清除缓存”重试')
      expect(document.querySelector('[data-testid="popup-cache-status"]')?.textContent).toBe('缓存清理失败，请点击“清除缓存”重试')
      await vi.advanceTimersByTimeAsync(3999);await drain()
      expect(btn().getAttribute('data-cache-state')).toBe('error')
      await vi.advanceTimersByTimeAsync(1);await drain()
      expect(btn().getAttribute('data-cache-state')).toBe('idle')

      // 超时 0ms 进入 unconfirmed 且可直接重试成功
      const hung=deferred()
      runtimeSend.mockReturnValueOnce(hung.promise).mockResolvedValueOnce({success:true})
      const pending=eventOf(btn())()
      await vi.advanceTimersByTimeAsync(15000);await pending;await drain()
      expect(btn().getAttribute('data-cache-state')).toBe('unconfirmed')
      expect(btn().hasAttribute('disabled')).toBe(false)
      expect(btn().textContent?.trim()).toBe('未确认')
      expect(btn().getAttribute('title')).toBe('暂未确认清除结果，请稍后刷新')
      await eventOf(btn())();await vi.advanceTimersByTimeAsync(320);await drain()
      expect(btn().getAttribute('data-cache-state')).toBe('cleared')
      await vi.advanceTimersByTimeAsync(2200);await drain()
      expect(btn().getAttribute('data-cache-state')).toBe('idle')
    }finally{error.mockRestore()}
  })
  it.each(['cached','pagehide','unmount'] as const)('[cache-feedback] %s 立即释放反馈定时器且重开不跳回旧状态',async reason=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});localized=true;await mount()
    const schedules=vi.spyOn(globalThis,'setTimeout'),releases=vi.spyOn(globalThis,'clearTimeout')
    runtimeSend.mockResolvedValue({success:true})
    try{
      await eventOf(document.querySelector('[data-testid="popup-clear-cache"]')!)();await drain()
      const feedbackTimers=schedules.mock.results.filter((_,index)=>schedules.mock.calls[index][1]===320)
      expect(feedbackTimers).toHaveLength(1)
      const feedbackTimer=feedbackTimers[0].value
      if(reason==='cached')shown.value=false;else if(reason==='pagehide')win.dispatchEvent(new win.Event('pagehide'));else app.unmount()
      await drain();expect(releases).toHaveBeenCalledWith(feedbackTimer)
      expect(state.cacheClearPhase).toBe('idle')
      if(reason==='cached'){shown.value=true;await drain()}else if(reason==='pagehide'){win.dispatchEvent(new win.Event('pageshow'));await drain()}
      if(reason!=='unmount'){
        await vi.advanceTimersByTimeAsync(4000);await drain()
        expect(state.cacheClearPhase).toBe('idle')
        expect(document.querySelector('[data-testid="popup-clear-cache"]')?.getAttribute('data-cache-state')).toBe('idle')
      }
    }finally{schedules.mockRestore();releases.mockRestore()}
  })
  it('赞赏打开不抢新焦点，旧遮罩不能关闭新弹窗；Tab/Escape 保持焦点归属',async()=>{
    await mount();const outsider=document.createElement('button');document.body.appendChild(outsider);const pending=eventOf(document.querySelector('.donation-button')!)();focused=outsider;await pending;expect(focused).toBe(outsider);const oldOverlay=eventOf(document.querySelector('.donation-overlay')!),oldClose=eventOf(document.querySelector('.donation-close')!);oldClose();expect(focused).toBe(outsider);await drain();await eventOf(document.querySelector('.donation-button')!)();await drain();const qr=document.querySelector('.donation-qr-frame')!;eventOf(qr)();await drain();expect(qr.getAttribute('aria-pressed')).toBe('true');eventOf(qr)();await drain();expect(qr.getAttribute('aria-pressed')).toBe('false');const overlay=document.querySelector('.donation-overlay')!;oldOverlay({target:overlay,currentTarget:overlay});expect(state.donationVisible).toBe(true);focused=outsider;const tab=new win.Event('keydown',{cancelable:true});Object.assign(tab,{key:'Tab',shiftKey:false});document.dispatchEvent(tab);expect(focused).toBe(document.querySelector('.donation-close'));const reverse=new win.Event('keydown',{cancelable:true});Object.assign(reverse,{key:'Tab',shiftKey:true});document.dispatchEvent(reverse);expect(focused).toBe(document.querySelector('.donation-kofi'));const escape=new win.Event('keydown',{cancelable:true});Object.assign(escape,{key:'Escape'});document.dispatchEvent(escape);expect(state.donationVisible).toBe(false);expect(focused).toBe(document.querySelector('.donation-button'))
  })
  it('赞赏的未完成焦点任务在关闭/失活后失效，缓存按钮不能重新打开',async()=>{
    await mount();const cached=eventOf(document.querySelector('.donation-button')!),pending=cached();state.donationVisible=false;await pending;expect(focused).toBe(document.body);await drain();await eventOf(document.querySelector('.donation-button')!)();const before=focused;shown.value=false;await drain();shown.value=true;await drain();cached();await drain();expect(state.donationVisible).toBe(false);expect(focused).toBe(before)
  })
  it.each(['settings','document'])('%s 的 API 失败可恢复，关闭后旧成功不关闭新会话',async target=>{
    await mount();const selector=target==='settings'?'.settings-button':'[data-feature="document-translation"]',api=target==='settings'?openOptions:createTab;api.mockRejectedValueOnce(new Error('fixture'));await eventOf(document.querySelector(selector)!)();expect(state.notice).toBe('');expect(document.querySelector('.notice')).toBeNull();expect(close).not.toHaveBeenCalled();const reply=deferred();api.mockReturnValueOnce(reply.promise);const cached=eventOf(document.querySelector(selector)!),pending=cached();await drain();expect(api).toHaveBeenCalledTimes(2);shown.value=false;await drain();shown.value=true;await drain();reply.resolve(undefined);await pending;cached();expect(api).toHaveBeenCalledTimes(2);expect(close).not.toHaveBeenCalled();await eventOf(document.querySelector(selector)!)();expect(close).toHaveBeenCalledOnce()
  })
})

describe('Popup 快捷键提示与能力边界',()=>{
  it('圈选快捷键冲突仅阻止启用，关闭及更换冲突方案后可恢复',async()=>{
    config.selectionAreaHotkey='custom';config.customSelectionAreaHotkey='Alt+J';config.selectionAreaEnabled=false
    config.quickTranslationProfiles=[{id:'occupied',enabled:true,action:'hover',hotkey:'Alt+J',service:'google',model:'',targetLanguage:'',displayMode:'inherit',fullPageMode:'inherit'}]
    await mount();await openFeature('image');eventOf(document.querySelector('[aria-label="启用或关闭圈选翻译"]')!)();await drain()
    expect(state.config.selectionAreaEnabled).toBe(false);expect(state.notice).toBe('quickTranslation.conflictProfilePopup');expect(state.noticeType).toBe('error');expect(document.querySelector('.hero-card .notice')).toBeNull();expect(document.querySelector('.drawer-surface .notice.error')?.textContent).toBe('quickTranslation.conflictProfilePopup');expect(state.config.quickTranslationProfiles).toHaveLength(1)
    eventOf(document.querySelector('.drawer-header > button')!)();await drain();expect(state.notice).toBe('')
    await openFeature('image');state.config.quickTranslationProfiles=[];await drain();eventOf(document.querySelector('[aria-label="启用或关闭圈选翻译"]')!)();await drain();expect(state.config.selectionAreaEnabled).toBe(true)
    state.config.quickTranslationProfiles=config.quickTranslationProfiles;await drain();eventOf(document.querySelector('[aria-label="启用或关闭圈选翻译"]')!)();await drain();expect(state.config.selectionAreaEnabled).toBe(false)
  })
  it('不支持圈选的浏览器保留已保存偏好，并明确隐藏不可执行的入口',async()=>{
    fixture.capabilities.areaTranslation=false;config.selectionAreaEnabled=true;await mount();await openFeature('image')
    expect(document.querySelector('[aria-label="启用或关闭圈选翻译"]')).toBeNull();expect(document.querySelector('.image-methods')?.textContent).toContain('当前浏览器暂不支持圈选翻译');expect(state.config.selectionAreaEnabled).toBe(true);expect(patches).not.toHaveBeenCalled()
  })
  it.each([
    {platform:'MacIntel',key:'Ctrl+Shift+PageUp',shown:'⌃+⇧+PgUp',compact:true},
    {platform:'Win32',key:'Ctrl+Shift+PageDown',shown:'Ctrl+Shift+PgDn',compact:false},
  ])('$platform 压缩快捷键显示保留完整title，长组合不挤占按钮标题',async({platform,key,shown,compact})=>{
    vi.stubGlobal('navigator',{platform,languages:['en-US'],onLine:true});locale.value='en-US';config.floatingBallHotkey='custom';config.customFloatingBallHotkey=key
    await mount();const toggle=button('page-translation');expect(toggle.getAttribute('title')).toContain(shown)
    expect(toggle.querySelector('.translate-label')?.textContent).toBe(compact?`popup.compact.translate (${shown})`:'popup.compact.translate');expect(commands()).toHaveLength(0)
  })
  it('页面只报告错误状态时展示通用诊断，后续成功清除而不泄漏无效详情',async()=>{
    await mount();const sender={id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0}
    runtimeEvent({type:'fullPageTranslationState',isTranslated:false,toolbarStatus:'error',documentToken:'popup-fixture-document',diagnostic:{code:'unknown-private',message:'private-message'}},sender);await waitForAsyncSelector('.fluentread-diagnostic')
    expect(document.querySelector('.fluentread-diagnostic')).not.toBeNull();expect(document.querySelector('.fluentread-diagnostic')?.textContent).not.toContain('private-message');expect(state.pageDiagnostic).toBeDefined()
    runtimeEvent({type:'fullPageTranslationState',isTranslated:true,toolbarStatus:'translated',documentToken:'popup-fixture-document'},sender);await drain();expect(document.querySelector('.fluentread-diagnostic')).toBeNull();expect(button('page-translation').getAttribute('aria-pressed')).toBe('true')
  })
  it.each([
    {mode:'random-each' as const,expectedSkin:'cyberpunk',expectedOptions:{forceReroll:true}},
    {mode:'random-daily' as const,expectedSkin:'editorial',expectedOptions:undefined},
  ])('pageshow 恢复在 $mode 模式下刷新 activeInterfaceSkin 并同步持久化启动外观',async({mode,expectedSkin,expectedOptions})=>{
    config.interfaceSkin='default';config.interfaceSkinMode=mode
    resolveRuntimeInterfaceSkinMock.mockImplementation((_skin:unknown,_mode?:unknown,options?:{forceReroll?:boolean})=>options?.forceReroll?expectedSkin:'default')
    await mount()
    expect(document.querySelector('.popup-shell')?.getAttribute('data-interface-skin')).toBe('default')
    resolveRuntimeInterfaceSkinMock.mockClear();applyInterfaceSkinMock.mockClear();persistPopupStartupAppearanceMock.mockClear()
    resolveRuntimeInterfaceSkinMock.mockReturnValueOnce(expectedSkin)
    win.dispatchEvent(new win.Event('pagehide'));await drain()
    win.dispatchEvent(new win.Event('pageshow'));await drain()
    expect(resolveRuntimeInterfaceSkinMock).toHaveBeenCalledWith('default',mode,expectedOptions)
    expect(state.activeInterfaceSkin).toBe(expectedSkin)
    expect(document.querySelector('.popup-shell')?.getAttribute('data-interface-skin')).toBe(expectedSkin)
    expect(applyInterfaceSkinMock).toHaveBeenCalledWith(expectedSkin)
    expect(persistPopupStartupAppearanceMock).toHaveBeenCalledWith(expectedSkin,config.theme,mode)
  })
  it('Thunderbird 弹窗接受同标签页邮件协议广播、按界面语言展示单一未打开邮件提示且刷新不重载邮件标签页',async()=>{
    localized=true;englishLoaded=true
    fixture.capabilities.browser='thunderbird'
    getTab.mockResolvedValue([{id:7,windowId:3,url:'about:3pane'}])
    send.mockImplementation(async(_id,message)=>message.type==='getFullPageTranslationState'?{status:'success',isTranslated:false,documentToken:'tb-mail-1'}:{status:'success',isTranslated:true,documentToken:'tb-mail-1'})
    await mount()
    expect(document.querySelector('[data-testid="section-translation"]')).toBeNull()
    runtimeEvent({type:'fullPageTranslationState',isTranslated:true,toolbarStatus:'translated',documentToken:'tb-mail-1'},{id:'fixture-extension',url:'imap://user@mail.example/fetch>UID>1',tab:{id:7,url:'about:3pane'},frameId:0})
    await drain()
    expect(button('page-translation').getAttribute('aria-pressed')).toBe('true')

    // 未打开邮件导致 page-unavailable 时，只展示单一 Thunderbird 本地化提示，不叠放通用浏览器诊断框。
    send.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
    await eventOf(button('page-translation'))()
    await drain()
    expect(document.querySelector('[data-testid="thunderbird-page-notice"]')?.textContent).toBe(zhCNMessages['diagnostics.thunderbird.openEmailFirst'])
    expect(document.querySelector('.fluentread-diagnostic')).toBeNull()

    // 切换英文界面后重试，提示文案随界面语言更新。
    locale.value='en-US'
    send.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
    await eventOf(button('page-translation'))()
    await drain()
    expect(document.querySelector('[data-testid="thunderbird-page-notice"]')?.textContent).toBe(enUSMessages['diagnostics.thunderbird.openEmailFirst'])
    expect(document.querySelector('.fluentread-diagnostic')).toBeNull()

    // 非 page-unavailable 诊断（如扩展更新 context-invalid）只展示诊断入口并清除邮件提示，且刷新只重读状态而不重载标签页。
    send.mockRejectedValueOnce(new Error('Extension context invalidated.'))
    await eventOf(button('page-translation'))()
    await waitForAsyncSelector('.fluentread-diagnostic')
    expect(document.querySelector('[data-testid="thunderbird-page-notice"]')).toBeNull()
    expect(document.querySelector('.fluentread-diagnostic')).not.toBeNull()
    expect(document.querySelector('[data-diagnostic-details-toggle]')!.getAttribute('aria-expanded')).toBe('true')
    const refreshButton=document.querySelector('[data-diagnostic-action="refresh"]')!
    expect(refreshButton).not.toBeNull()
    send.mockResolvedValueOnce({status:'success',isTranslated:true,toolbarStatus:'translated',documentToken:'tb-mail-2'})
    await eventOf(refreshButton)()
    await drain()
    expect(reloadTab).not.toHaveBeenCalled()
    expect(document.querySelector('.fluentread-diagnostic')).toBeNull()
    expect(document.querySelector('[data-testid="thunderbird-page-notice"]')).toBeNull()
  })
  it('Safari 设置入口在 openOptionsPage 拒绝时回退 tabs.create，并在 page-unavailable 时提供同步手势站点授权与遮蔽 URL 指引',async()=>{
    localized=true
    fixture.capabilities.browser='safari'
    openOptions.mockRejectedValueOnce(new Error('openOptionsPage unavailable on Safari'))
    await mount();await drain()

    // 1. Safari openOptionsPage rejects -> falls back to tabs.create('extension://options.html') and closes popup.
    await eventOf(document.querySelector('.settings-button')!)()
    await drain()
    expect(openOptions).toHaveBeenCalledTimes(1)
    expect(createTab).toHaveBeenCalledWith({url:'extension://options.html'})
    expect(close).toHaveBeenCalledTimes(1)

    // 2. Safari known-origin page-unavailable -> shows Safari site-access card with synchronous click-gesture grant.
    send.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
    await eventOf(button('page-translation'))()
    await waitForAsyncSelector('[data-testid="safari-site-access"]')
    expect(document.querySelector('.fluentread-diagnostic')).toBeNull()
    const siteCard=document.querySelector('[data-testid="safari-site-access"]')!
    expect(siteCard).not.toBeNull()
    expect(document.querySelector('[data-testid="safari-site-access-message"]')?.textContent).toContain('example.com')

    const gate=deferred<boolean>()
    requestOriginAccess.mockReturnValueOnce(gate.promise)
    hasOriginAccess.mockResolvedValueOnce('granted')
    const allowBtn=document.querySelector('[data-testid="safari-site-allow"]')!
    const granting=eventOf(allowBtn)()
    // requestSafariOriginAccess MUST be invoked synchronously before any await.
    expect(requestOriginAccess).toHaveBeenCalledTimes(1)
    expect(requestOriginAccess).toHaveBeenCalledWith('https://example.com/*')
    gate.resolve(true)
    await granting
    await drain()
    expect(document.querySelector('[data-testid="safari-site-refresh"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="safari-site-access-message"]')?.textContent).toContain('example.com')

    // Dismissing hides the Safari site-access card.
    await eventOf(document.querySelector('[data-testid="safari-site-dismiss"]')!)()
    await drain()
    expect(document.querySelector('[data-testid="safari-site-access"]')).toBeNull()

    // 3. Denied grant shows denial feedback and allows retry.
    send.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
    await eventOf(button('page-translation'))()
    await drain()
    requestOriginAccess.mockResolvedValueOnce(false)
    await eventOf(document.querySelector('[data-testid="safari-site-allow"]')!)()
    await drain()
    expect(document.querySelector('[data-testid="safari-site-access-message"]')?.textContent).toBe(zhCNMessages['safari.permissions.accessDenied'])

    // 4. Redacted empty tab.url on Safari -> shows Safari Settings guidance without allow button.
    getTab.mockResolvedValue([{id:9,windowId:3,url:''}])
    tabEvent('onActivated',{tabId:9,windowId:3})
    await drain()
    send.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
    await eventOf(button('page-translation'))()
    await waitForAsyncSelector('[data-testid="safari-site-access"]')
    expect(document.querySelector('[data-testid="safari-site-access"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="safari-site-allow"]')).toBeNull()
    expect(document.querySelector('[data-testid="safari-site-access-message"]')?.textContent).toBe(zhCNMessages['safari.permissions.sitePromptRedacted'])
  })
  it('Safari 已有可用免费线路时隐藏冗余提示横幅，并清除弹窗首次自动聚焦的语言输入框',async()=>{
    config.service='freeTranslation';config.freeTranslationOrder=['microsoft','google'];fixture.capabilities.browser='safari'
    readAccess.mockResolvedValue({supported:true,grantedIds:['microsoft','google'],preferredGrant:null})
    await mount();await drain()
    expect(document.querySelector('[data-testid="safari-free-pool"]')).toBeNull()
    expect(state.freePoolStatus).toBe('safari.freePool.availableCount')

    // Initial Safari popover autofocus on .popup-language-select .el-select__input before user interaction is blurred.
    const wrapper=document.createElement('div')
    wrapper.className='popup-language-select'
    const input=document.createElement('input')
    input.className='el-select__input'
    const blurSpy=vi.spyOn(input,'blur')
    wrapper.appendChild(input)
    document.body.appendChild(wrapper)
    const focusEvent=new win.Event('focusin',{bubbles:true})
    input.dispatchEvent(focusEvent)
    expect(blurSpy).toHaveBeenCalledTimes(1)

    // After user pointer or keyboard interaction, subsequent focus on the language select is preserved.
    document.dispatchEvent(new win.Event('pointerdown',{bubbles:true}))
    input.dispatchEvent(new win.Event('focusin',{bubbles:true}))
    expect(blurSpy).toHaveBeenCalledTimes(1)
  })
  it('Safari 隐藏顶部赞助按钮与赞赏弹窗，非 Safari 浏览器保持原样',async()=>{
    fixture.capabilities.browser='safari'
    await mount();await drain()
    expect(document.querySelector('.donation-button')).toBeNull()
    expect(document.querySelector('.donation-overlay')).toBeNull()
    expect(document.querySelector('a[href*="ko-fi"]')).toBeNull()
    expect(document.querySelector('img[src*="approve.jpg"]')).toBeNull()
    expect(document.querySelector('.settings-button')).not.toBeNull()
    await state.donationActions.open()
    await drain()
    expect(state.donationVisible).toBe(false)
    expect(document.querySelector('.donation-overlay')).toBeNull()
    // Even if donationVisible were flipped directly, the overlay must never mount on Safari.
    state.donationVisible=true
    await drain()
    expect(document.querySelector('.donation-overlay')).toBeNull()

    // Image/area capability-unavailable notices use browser-neutral copy without mentioning Chrome.
    fixture.capabilities.imageTranslation=false
    fixture.capabilities.areaTranslation=false
    state.donationVisible=false
    await openFeature('image')
    const imageDrawerText=document.querySelector('.image-methods')?.textContent ?? ''
    expect(imageDrawerText).toContain('ocr.packs.unavailable')
    expect(imageDrawerText).toContain('area.settings.unavailable')
    expect(imageDrawerText).not.toMatch(/Chrome/i)

    // Non-Safari (Chrome / Firefox) retains the sponsor button as before.
    fixture.capabilities.browser='chrome'
    await drain()
    expect(document.querySelector('.donation-button')).not.toBeNull()
    fixture.capabilities.browser='firefox'
    await drain()
    expect(document.querySelector('.donation-button')).not.toBeNull()
  })
  it('Thunderbird 弹窗在翻译元信息栏展示自动翻译邮件胶囊并持久化、隐藏站点规则、省略快捷键后缀并保留显示模式切换',async()=>{
    localized=true;englishLoaded=true
    vi.stubGlobal('navigator',{platform:'MacIntel',languages:['zh-CN'],onLine:true})
    fixture.capabilities.browser='thunderbird'
    config.floatingBallHotkey='Alt+T';config.autoTranslate=false;config.display=1
    getTab.mockResolvedValue([{id:7,windowId:3,url:'about:3pane'}])
    send.mockImplementation(async(_id,message)=>message.type==='getFullPageTranslationState'?{status:'success',isTranslated:false,documentToken:'tb-mail-auto'}:{status:'success',isTranslated:message.action==='fullPage',documentToken:'tb-mail-auto'})
    await mount()
    const {messages,records}=await attachPersistence()

    const meta=document.querySelector('.translation-meta')!
    const autoButton=()=>button('thunderbird-auto-translate')
    const displayToggle=()=>button('popup-display-mode')
    const translateButton=()=>button('page-translation')

    // 隐藏网站规则与局部翻译，左侧展示自动翻译邮件胶囊，右侧保留双语/仅译文按钮。
    expect(document.querySelector('[data-popup-module="siteRule"]')).toBeNull()
    expect(document.querySelector('[data-testid="section-translation"]')).toBeNull()
    expect(meta.contains(autoButton())).toBe(true)
    expect(meta.contains(displayToggle())).toBe(true)
    expect(autoButton().classList.contains('site-rule-button')).toBe(true)
    expect(autoButton().getAttribute('aria-pressed')).toBe('false')
    expect(autoButton().classList.contains('enabled')).toBe(false)
    expect(autoButton().textContent?.trim()).toBe(thunderbirdPopupMessages['zh-CN']['popup.quickSettings.autoTranslateEmails'])
    expect(getThunderbirdPopupMessages('unknown-locale')).toBe(thunderbirdPopupMessages['zh-CN'])

    // 主按钮文案与 title 均省略（⌥+T）快捷键后缀（翻译/还原两态均省略）。
    expect(translateButton().querySelector('.translate-label')?.textContent).toBe(zhCNMessages['popup.compact.translate'])
    expect(translateButton().getAttribute('title')).toBe(zhCNMessages['popup.translateCurrentPage'])
    runtimeEvent({type:'fullPageTranslationState',isTranslated:true,toolbarStatus:'translated',documentToken:'tb-mail-auto'},{id:'fixture-extension',url:'imap://user@mail.example/fetch>UID>2',tab:{id:7,url:'about:3pane'},frameId:0})
    await drain()
    expect(translateButton().querySelector('.translate-label')?.textContent).toBe(zhCNMessages['popup.compact.restore'])
    expect(translateButton().getAttribute('title')).toBe(zhCNMessages['popup.restoreCurrentPage'])

    // 点击自动翻译邮件胶囊可切换 config.autoTranslate 并通过共享持久化队列保存。
    const staleEnableToggle=eventOf(autoButton())
    eventOf(autoButton())();await drain();await persistenceStore!.waitForConfigPersistenceQueue();await drain()
    expect(state.config.autoTranslate).toBe(true)
    expect(autoButton().getAttribute('aria-pressed')).toBe('true')
    expect(autoButton().classList.contains('enabled')).toBe(true)
    expect(records.get('local:config')).toMatchObject({autoTranslate:true})
    expect(messages.at(-1)!.config).toEqual({autoTranslate:true})

    // 切换英文界面时胶囊文案随之更新，再次点击关闭自动翻译邮件并保存。
    locale.value='en-US';await drain()
    expect(autoButton().textContent?.trim()).toBe(thunderbirdPopupMessages['en-US']['popup.quickSettings.autoTranslateEmails'])
    eventOf(autoButton())();await drain();await persistenceStore!.waitForConfigPersistenceQueue();await drain()
    expect(state.config.autoTranslate).toBe(false)
    expect(autoButton().getAttribute('aria-pressed')).toBe('false')
    expect(records.get('local:config')).toMatchObject({autoTranslate:false})

    // 过期回调不能改写已变更的状态。
    const savedCount=messages.length
    staleEnableToggle();await drain()
    expect(state.config.autoTranslate).toBe(false)
    expect(messages).toHaveLength(savedCount)

    // 双语/仅译文按钮仍可正常切换。
    eventOf(displayToggle())();await drain();await persistenceStore!.waitForConfigPersistenceQueue();await drain()
    expect(state.config.display).toBe(0)
  })
  it('普通浏览器弹窗不展示 Thunderbird 自动翻译邮件胶囊',async()=>{
    await mount()
    expect(document.querySelector('[data-testid="thunderbird-auto-translate"]')).toBeNull()
    expect(document.querySelector('[data-popup-module="siteRule"]')).not.toBeNull()
  })
  it('异步诊断组件或非默认皮肤品牌装饰加载失败时优雅降级，不留下空白或未捕获错误',async()=>{
    config.interfaceSkin='sakura'
    vi.doMock('@/src/features/self-help/ui/DiagnosticNotice.vue',()=>({get default(){throw new Error('chunk load failed')}}))
    vi.doMock('@/src/ui/components/PopupBrandIcon.vue',()=>({get default(){throw new Error('chunk load failed')}}))
    try {
      await mount()
      const errorHandler=vi.fn();app.config.errorHandler=errorHandler
      for(let i=0;i<100&&!document.querySelector('.brand-icon-link img.popup-brand-img');i++){await new Promise<void>(resolve=>rawSetTimeout(resolve,2));await settle()}
      expect(document.querySelector('.brand-icon-link img.popup-brand-img')?.getAttribute('src')).toBe('/icon/64.png')
      runtimeEvent({type:'fullPageTranslationState',isTranslated:false,toolbarStatus:'error',documentToken:'popup-fixture-document',diagnostic:{code:'authentication'}},{id:'fixture-extension',url:'https://example.com/a',tab:{id:7,url:'https://example.com/a'},frameId:0})
      for(let i=0;i<100&&!document.querySelector('[data-async-load-error="diagnostic"]');i++){await new Promise<void>(resolve=>rawSetTimeout(resolve,2));await settle()}
      const fallback=document.querySelector('[data-async-load-error="diagnostic"]')
      expect(fallback).not.toBeNull()
      expect(fallback?.getAttribute('role')).toBe('alert')
      expect(fallback?.textContent).toBe('diagnostics.authentication.summary')
      expect(errorHandler).not.toHaveBeenCalled()
    } finally {
      vi.doUnmock('@/src/features/self-help/ui/DiagnosticNotice.vue')
      vi.doUnmock('@/src/ui/components/PopupBrandIcon.vue')
    }
  })
  it('冷路径故障诊断、赞赏浮层、Safari 站点授权与次级抽屉内容通过 defineAsyncComponent 懒加载',async()=>{
    const source=readFileSync(resolve(process.cwd(),'src/app/popup/PopupApp.vue'),'utf8')
    expect(source).not.toMatch(/^import\s+DiagnosticNotice\b/mu)
    expect(source).not.toMatch(/^import\s+PopupDonationOverlay\b/mu)
    expect(source).not.toMatch(/^import\s+PopupSafariSiteAccessCard\b/mu)
    expect(source).not.toMatch(/^import\s+PopupSecondaryDrawerContent\b/mu)
    expect(source).toContain("import('@/src/features/self-help/ui/DiagnosticNotice.vue')")
    expect(source).toContain("import('./PopupDonationOverlay.vue')")
    expect(source).toContain("defineAsyncComponent(() => import('./PopupSafariSiteAccessCard.vue'))")
    expect(source).toContain("defineAsyncComponent(() => import('./PopupSecondaryDrawerContent.vue'))")
    const [donationOverlay,safariSiteAccessCard,secondaryDrawerContent]=await Promise.all([
      import('@/src/app/popup/PopupDonationOverlay.vue'),
      import('@/src/app/popup/PopupSafariSiteAccessCard.vue'),
      import('@/src/app/popup/PopupSecondaryDrawerContent.vue'),
    ])
    expect(donationOverlay.default).toBeDefined()
    expect(safariSiteAccessCard.default).toBeDefined()
    expect(secondaryDrawerContent.default).toBeDefined()
    await mount()
    expect(document.querySelector('.fluentread-diagnostic')).toBeNull()
    expect(document.querySelector('.donation-overlay')).toBeNull()
    expect(document.querySelector('[data-testid="safari-site-access"]')).toBeNull()
    expect(document.querySelector('.drawer-content')).toBeNull()
  })
  it('当前页智能高亮按钮复用页面状态与既有消息协议切换开关，并在不支持、失败或失活时优雅降级',async()=>{
    // 1) 从 getFullPageTranslationState 直接同步高亮初始状态并通过 SET_INFORMATION_HIGHLIGHT_ENABLED 切换
    send.mockImplementation(async(_id,message)=>{
      if(message.type==='getFullPageTranslationState') return {status:'success',isTranslated:false,documentToken:'doc-h1',informationHighlight:{enabled:true,phase:'active'},informationHighlightSupported:true}
      if(message.type==='SET_INFORMATION_HIGHLIGHT_ENABLED') return {success:true,state:{enabled:message.enabled,phase:message.enabled?'active':'idle'}}
      return {status:'success'}
    })
    await mount()
    const btn=()=>document.querySelector<HTMLButtonElement>('[data-testid="popup-information-highlight"]')!
    const slot=()=>document.querySelector<HTMLElement>('.translation-meta .translation-tools .display-mode-slot')!
    expect(document.querySelector('.information-highlight-row')).toBeNull()
    expect(btn()).not.toBeNull()
    expect(btn().closest('.display-mode-slot')).toBe(slot())
    expect(slot().getAttribute('data-tool-count')).toBe('3')
    expect(slot().contains(button('page-font-entry'))).toBe(true)
    expect(slot().contains(button('popup-display-mode'))).toBe(true)
    expect(btn().getAttribute('aria-checked')).toBe('true')
    expect(btn().classList.contains('is-active')).toBe(true)
    expect(btn().getAttribute('aria-description')).toBe('informationHighlight.phase.active')
    await eventOf(btn())();await drain()
    expect(send).toHaveBeenCalledWith(7,{type:'SET_INFORMATION_HIGHLIGHT_ENABLED',enabled:false},{frameId:0})
    expect(btn().getAttribute('aria-checked')).toBe('false')
    expect(btn().classList.contains('is-active')).toBe(false)
    expect(btn().getAttribute('aria-description')).toBe('informationHighlight.phase.idle')
    await eventOf(btn())();await drain()
    expect(send).toHaveBeenCalledWith(7,{type:'SET_INFORMATION_HIGHLIGHT_ENABLED',enabled:true},{frameId:0})
    expect(btn().getAttribute('aria-checked')).toBe('true')
    expect(btn().classList.contains('is-active')).toBe(true)
    state.config.disabledExtensionDomains=['example.com'];await drain()
    expect(btn().hasAttribute('disabled')).toBe(true)
    expect(btn().getAttribute('aria-description')).toBe('informationHighlight.siteDisabled')
    state.config.disabledExtensionDomains=[];await drain()

    // 2) 未在初始快照中返回高亮状态时，点击先读 GET_INFORMATION_HIGHLIGHT_STATE 再发 SET_INFORMATION_HIGHLIGHT_ENABLED
    app?.unmount();await settle();send.mockClear()
    send.mockImplementation(async(_id,message)=>{
      if(message.type==='getFullPageTranslationState') return {status:'success',isTranslated:false,documentToken:'doc-h2'}
      if(message.type==='GET_INFORMATION_HIGHLIGHT_STATE') return {success:true,state:{enabled:false,phase:'idle'}}
      if(message.type==='SET_INFORMATION_HIGHLIGHT_ENABLED') return {success:true,state:{enabled:message.enabled,phase:'active'}}
      return {status:'success'}
    })
    await mount()
    expect(btn().getAttribute('aria-checked')).toBe('false')
    await eventOf(btn())();await drain()
    expect(send.mock.calls.map(c=>c[1])).toEqual([
      {type:'getFullPageTranslationState'},
      {type:'GET_INFORMATION_HIGHLIGHT_STATE'},
      {type:'SET_INFORMATION_HIGHLIGHT_ENABLED',enabled:true},
    ])
    expect(btn().getAttribute('aria-checked')).toBe('true')

    // 3) GET_INFORMATION_HIGHLIGHT_STATE 返回 unsupported 或失败时自动禁用按钮
    app?.unmount();await settle();send.mockClear()
    send.mockImplementation(async(_id,message)=>{
      if(message.type==='getFullPageTranslationState') return {status:'success',isTranslated:false,documentToken:'doc-h3'}
      if(message.type==='GET_INFORMATION_HIGHLIGHT_STATE') return {success:true,state:{enabled:false,phase:'unsupported'}}
      return {status:'success'}
    })
    await mount()
    await eventOf(btn())();await drain()
    expect(btn().hasAttribute('disabled')).toBe(true)
    expect(btn().getAttribute('aria-description')).toBe('informationHighlight.phase.unsupported')
    expect(btn().getAttribute('title')).toBe('informationHighlight.phase.unsupported')

    // 4) GET_INFORMATION_HIGHLIGHT_STATE 返回 success:false 或抛错时自动禁用
    app?.unmount();await settle();send.mockClear()
    send.mockImplementation(async(_id,message)=>{
      if(message.type==='getFullPageTranslationState') return {status:'success',isTranslated:false,documentToken:'doc-h4'}
      if(message.type==='GET_INFORMATION_HIGHLIGHT_STATE') return {success:false,error:'INFORMATION_HIGHLIGHT_PAGE_UNAVAILABLE'}
      return {status:'success'}
    })
    await mount()
    await eventOf(btn())();await drain()
    expect(btn().hasAttribute('disabled')).toBe(true)
    expect(btn().getAttribute('aria-description')).toBe('informationHighlight.phase.unsupported')
    expect(btn().getAttribute('title')).toBe('informationHighlight.phase.unsupported')

    // 5) SET_INFORMATION_HIGHLIGHT_ENABLED 返回失败或抛错时优雅回退并支持页面切换中断
    app?.unmount();await settle();send.mockClear()
    send.mockImplementation(async(_id,message)=>{
      if(message.type==='getFullPageTranslationState') return {status:'success',isTranslated:false,documentToken:'doc-h5',informationHighlight:{enabled:false,phase:'idle'},informationHighlightSupported:true}
      if(message.type==='SET_INFORMATION_HIGHLIGHT_ENABLED') return {success:false,state:{enabled:false,phase:'idle'}}
      return {status:'success'}
    })
    await mount()
    await eventOf(btn())();await drain()
    expect(btn().getAttribute('aria-checked')).toBe('false')

    send.mockImplementation(async(_id,message)=>{
      if(message.type==='SET_INFORMATION_HIGHLIGHT_ENABLED') throw new Error('channel closed')
      return {status:'success'}
    })
    await eventOf(btn())();await drain()
    expect(btn().hasAttribute('disabled')).toBe(true)

    // 6) 标签页导航切换或并发请求失活时丢弃迟到高亮回复
    app?.unmount();await settle();send.mockClear()
    const pendingRead=deferred(),pendingSet=deferred()
    send.mockImplementation(async(_id,message)=>{
      if(message.type==='getFullPageTranslationState') return {status:'success',isTranslated:false,documentToken:'doc-h6'}
      if(message.type==='GET_INFORMATION_HIGHLIGHT_STATE') return pendingRead.promise
      if(message.type==='SET_INFORMATION_HIGHLIGHT_ENABLED') return pendingSet.promise
      return {status:'success'}
    })
    await mount()
    const firstClick=eventOf(btn())();await drain()
    // 忙碌中重复点击忽略
    expect(btn().getAttribute('aria-busy')).toBe('true')
    eventOf(btn())()
    // 失活后迟到 GET 回复不生效
    win.dispatchEvent(new win.Event('pagehide'));await drain()
    pendingRead.resolve({success:true,state:{enabled:true,phase:'active'}});await firstClick;await drain()
    expect(btn().getAttribute('aria-checked')).toBe('false')

    // 恢复后：新页面切换导致 target 返回 undefined；以及 SET 途中 pagehide 丢弃回复
    win.dispatchEvent(new win.Event('pageshow'));await drain()
    getTab.mockResolvedValue([{id:9,windowId:3,url:'https://changed.example/'}])
    await eventOf(btn())();await drain()
    expect(state.currentSiteDomain).toBe('changed.example')

    send.mockImplementation(async(_id,message)=>{
      if(message.type==='getFullPageTranslationState') return {status:'success',isTranslated:false,documentToken:'doc-h7',informationHighlight:{enabled:false,phase:'idle'},informationHighlightSupported:true}
      if(message.type==='SET_INFORMATION_HIGHLIGHT_ENABLED') return pendingSet.promise
      return {status:'success'}
    })
    getTab.mockResolvedValue([{id:9,windowId:3,url:'https://changed.example/'}])
    win.dispatchEvent(new win.Event('pageshow'));await drain()
    const setClick=eventOf(btn())();await drain()
    win.dispatchEvent(new win.Event('pagehide'));await drain()
    pendingSet.resolve({success:true,state:{enabled:true,phase:'active'}});await setClick;await drain()
    expect(btn().getAttribute('aria-checked')).toBe('false')

    // 7) file:// 本地 HTML 页面：domain 为空但页面支持智能高亮，且不含已移除的眼睛按钮 (#1827)
    app?.unmount();await settle();send.mockClear()
    getTab.mockResolvedValue([{id:12,windowId:4,url:'file:///D:/docs/07_session.html'}])
    send.mockImplementation(async(_id,message)=>{
      if(message.type==='getFullPageTranslationState') return {status:'success',isTranslated:false,documentToken:'doc-file-1',informationHighlight:{enabled:false,phase:'idle'},informationHighlightSupported:true}
      if(message.type==='SET_INFORMATION_HIGHLIGHT_ENABLED') return {success:true,state:{enabled:message.enabled,phase:message.enabled?'active':'idle'}}
      return {status:'success'}
    })
    await mount()
    expect(state.currentSiteDomain).toBe('')
    expect(btn().hasAttribute('disabled')).toBe(false)
    expect(btn().getAttribute('aria-description')).toBe('informationHighlight.phase.idle')
    expect(document.querySelector('[data-testid="popup-information-highlight-visibility"]')).toBeNull()
    expect(document.querySelector('[data-tool-count]')?.getAttribute('data-tool-count')).toBe('3')
    await eventOf(btn())();await drain()
    expect(send).toHaveBeenCalledWith(12,{type:'SET_INFORMATION_HIGHLIGHT_ENABLED',enabled:true},{frameId:0})
    expect(btn().getAttribute('aria-checked')).toBe('true')
    await eventOf(btn())();await drain()
    expect(send).toHaveBeenCalledWith(12,{type:'SET_INFORMATION_HIGHLIGHT_ENABLED',enabled:false},{frameId:0})
    expect(btn().getAttribute('aria-checked')).toBe('false')

    // 8) file:// 未授权访问文件 URL -> 禁用按钮并显示本地文件权限提示
    app?.unmount();await settle();send.mockClear()
    isAllowedFileSchemeAccess.mockResolvedValueOnce(false)
    send.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
    await mount()
    expect(btn().hasAttribute('disabled')).toBe(true)
    expect(btn().getAttribute('title')).toBe('diagnostics.local-file-access-required.title')
    expect(btn().getAttribute('aria-description')).toBe('diagnostics.local-file-access-required.title')

    // 9) chrome:// 内部页面仍保持禁用并显示 unsupported
    app?.unmount();await settle();send.mockClear()
    getTab.mockResolvedValue([{id:13,windowId:4,url:'chrome://extensions'}])
    send.mockRejectedValueOnce(new Error('access denied'))
    await mount()
    expect(btn().hasAttribute('disabled')).toBe(true)
    expect(btn().getAttribute('title')).toBe('informationHighlight.phase.unsupported')
  })
  it('插件关闭时展示内联开启横幅，一键开启持久化 on:true 并保留通用设置入口',async()=>{
    config.on=false;await mount()
    const banner=button('popup-disabled-banner'),enableBtn=button('popup-disabled-banner-enable'),settingsBtn=button('popup-disabled-banner-settings')
    expect(banner).not.toBeNull()
    const gate=deferred<void>();patches.mockReturnValueOnce(gate.promise)
    eventOf(enableBtn)();eventOf(enableBtn)();await drain()
    expect(patches).toHaveBeenCalledTimes(1);expect(patches).toHaveBeenCalledWith({on:true})
    gate.resolve();await drain()
    expect(state.config.on).toBe(true);expect(document.querySelector('[data-testid="popup-disabled-banner"]')).toBeNull()

    // 持久化失败时不强行开启，保留用户重试与设置入口。
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{})
    try{
      state.config.on=false;await drain()
      patches.mockRejectedValueOnce(new Error('save failed'))
      await eventOf(button('popup-disabled-banner-enable'))();await drain()
      expect(state.config.on).toBe(false);expect(warn).toHaveBeenCalled()
      eventOf(button('popup-disabled-banner-settings'))();await drain()
      expect(createTab).toHaveBeenLastCalledWith({url:'extension://options.html#settings-general'})
    }finally{warn.mockRestore()}
    expect(settingsBtn).not.toBeNull()
  })
  it('交互式语言互换支持显式语言对交换与自动检测下的智能目标切换，禁用态锁定',async()=>{
    config.from='en';config.to='ja';await mount()
    const swap=()=>button('popup-language-swap')
    expect(swap().getAttribute('aria-label')).toBe('popup.languageSwap.swap')
    expect(swap().hasAttribute('disabled')).toBe(false)
    eventOf(swap())();await drain()
    expect(state.config.from).toBe('ja');expect(state.config.to).toBe('en')

    // from === 'auto' 时，简体中文界面在 zh-Hans 与 en 间切换，繁体中文界面在 zh-Hant 与 en 间切换。
    state.config.from='auto';state.config.to='zh-Hans';await drain()
    expect(swap().getAttribute('aria-label')).toContain('popup.languageSwap.toggleTarget')
    eventOf(swap())();await drain();expect(state.config.to).toBe('en')
    eventOf(swap())();await drain();expect(state.config.to).toBe('zh-Hans')

    locale.value='zh-TW';state.config.to='zh-Hant';await drain()
    eventOf(swap())();await drain();expect(state.config.to).toBe('en')
    eventOf(swap())();await drain();expect(state.config.to).toBe('zh-Hant')

    // 英文界面时记住原非英文目标或回退 zh-Hans 与 en 切换。
    locale.value='en-US';state.config.to='ja';await drain()
    eventOf(swap())();await drain();expect(state.config.to).toBe('en')
    eventOf(swap())();await drain();expect(state.config.to).toBe('ja')

    // 插件关闭后按钮禁用，过期点击无效。
    const stale=eventOf(swap())
    state.config.on=false;await drain()
    expect(swap().hasAttribute('disabled')).toBe(true)
    stale();await drain();expect(state.config.to).toBe('ja')
  })
  it('服务面板触发 configureService 时携带 service 与 returnTabId 打开服务配置页并关闭弹窗',async()=>{
    executeServicePicker=true;config.service='google';config.hoverTranslationService='deepseek';await mount()
    eventOf(document.querySelector('.provider-summary')!)()
    for(const deadline=Date.now()+2000;Date.now()<deadline&&!document.querySelector('[data-configure-service="deepseek"]');){await drain();await new Promise(resolve=>setTimeout(resolve,2))}
    const configureBtn=document.querySelector('[data-configure-service="deepseek"]')!
    expect(configureBtn).not.toBeNull()
    eventOf(configureBtn)();await drain()
    expect(createTab).toHaveBeenCalledWith({url:'extension://options.html?service=deepseek&returnTabId=7#settings-services'})
    expect(close).toHaveBeenCalledOnce()
  })
  it('用户主动触发翻译硬失败时自动展开诊断浮层，按 Escape 可在弹窗任意焦点处收起，后台广播保持折叠',async()=>{
    vi.doUnmock('@/src/features/self-help/ui/DiagnosticNotice.vue')
    config.animations=false;await mount()
    send.mockRejectedValueOnce(new Error('Failed to fetch'))
    await eventOf(button('page-translation'))();await waitForAsyncSelector('[data-diagnostic-details-toggle]')
    const trigger=document.querySelector('[data-diagnostic-details-toggle]')!
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(trigger.getAttribute('data-diagnostic-animated')).toBe('false')
    expect(document.querySelector('[data-diagnostic-details]')).not.toBeNull()
    // Escape 从 Popup 全局键监听收起自动展开的恢复浮层。
    const esc=new win.Event('keydown');Object.assign(esc,{key:'Escape'})
    document.dispatchEvent(esc);await drain()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('[data-diagnostic-details]')).toBeNull()
  })
  it('顶栏不再展示命令面板快捷键入口按钮，保持顶栏紧凑且不影响命令面板配置',async()=>{
    localized=true
    config.commandPaletteEnabled=true;config.commandPaletteHotkey='Alt+K'
    send.mockImplementation(async(_id,message)=>message.type==='getFullPageTranslationState'?{isTranslated:false,documentToken:'popup-fixture-document'}:{status:'success'})
    await mount()
    expect(document.querySelector('[data-testid="popup-command-palette"]')).toBeNull()
    expect(document.querySelector('.header-actions .command-palette-entry')).toBeNull()
    expect(config.commandPaletteEnabled).toBe(true)
  })
  it('同语种诊断的 switch-language 动作在推荐语言不同时一键切换目标语言并重译，在推荐语言相同时聚焦目标语言下拉框',async()=>{
    localized=true
    config.uiLanguage='zh-CN';config.to='en'
    let translated=true
    send.mockImplementation(async(_id,message)=>{
      if(message.type==='getFullPageTranslationState')return{isTranslated:translated,toolbarStatus:'idle',documentToken:'popup-fixture-document',diagnostic:{code:'same-target-language'}}
      if(message.type==='contextMenuTranslate'&&message.action==='restore'){translated=false;return{status:'success',isTranslated:false,toolbarStatus:'idle',documentToken:'popup-fixture-document'}}
      if(message.type==='contextMenuTranslate'&&message.action==='fullPage'){translated=true;return{status:'success',isTranslated:true,toolbarStatus:'translating',documentToken:'popup-fixture-document'}}
      return{status:'success'}
    })
    await mount();await waitForAsyncSelector('[data-diagnostic-details-toggle]')
    expect(state.pageDiagnostic?.code).toBe('same-target-language')
    await state.diagnosticAction('switch-language');await drain()
    expect(state.config.to).toBe('zh-Hans')
    expect(state.pageDiagnostic).toBeUndefined()
    expect(send.mock.calls.filter(([,m])=>m.type==='contextMenuTranslate').map(([,m])=>m.action)).toEqual(['restore','fullPage'])
  })
  it('英文界面且目标语言已是英语时，switch-language 动作关闭诊断并聚焦目标语言选择器',async()=>{
    localized=true
    config.uiLanguage='en-US';config.to='en'
    send.mockImplementation(async(_id,message)=>message.type==='getFullPageTranslationState'?{isTranslated:true,toolbarStatus:'idle',documentToken:'popup-fixture-document',diagnostic:{code:'same-target-language'}}:{status:'success'})
    await mount();await waitForAsyncSelector('[data-diagnostic-details-toggle]')
    const targetEl=document.querySelector<HTMLElement>('[data-testid="popup-target-language"]')
    expect(targetEl).not.toBeNull()
    const focusSpy=vi.spyOn(targetEl!,'focus')
    await state.diagnosticAction('switch-language');await drain()
    expect(state.config.to).toBe('en')
    expect(state.pageDiagnostic).toBeUndefined()
    expect(focusSpy).toHaveBeenCalled()
  })
  it('在同语种空跳过会话下手动修改目标语言时，自动清除诊断并还原空会话以便一次点击即翻译',async()=>{
    localized=true
    config.uiLanguage='zh-CN';config.to='en'
    send.mockImplementation(async(_id,message)=>{
      if(message.type==='getFullPageTranslationState')return{isTranslated:true,toolbarStatus:'idle',documentToken:'popup-fixture-document',diagnostic:{code:'same-target-language'}}
      if(message.type==='contextMenuTranslate'&&message.action==='restore')return{status:'success',isTranslated:false,toolbarStatus:'idle',documentToken:'popup-fixture-document'}
      return{status:'success'}
    })
    await mount();await waitForAsyncSelector('[data-diagnostic-details-toggle]')
    expect(state.pageTranslated).toBe(true)
    state.config.to='zh-Hans';await drain()
    expect(state.pageDiagnostic).toBeUndefined()
    expect(send).toHaveBeenCalledWith(7,{type:'contextMenuTranslate',action:'restore'},{frameId:0})
    expect(state.pageTranslated).toBe(false)
  })
  it('快捷功能区直接展示 2x2 网格且不渲染折叠标题栏，即使存在旧折叠缓存也始终展开',async()=>{
    const backing=new Map<string,string>([['fluentread.popup.quickFeaturesExpanded','false']])
    vi.stubGlobal('localStorage',{
      getItem:(k:string)=>backing.has(k)?backing.get(k)!:null,
      setItem:(k:string,v:string)=>{backing.set(k,String(v))},
      removeItem:(k:string)=>{backing.delete(k)},
    })
    await mount();patches.mockClear()
    const section=document.querySelector<HTMLElement>('[data-popup-module="quickFeatures"]')!
    const grid=section.querySelector<HTMLElement>('.feature-grid')!
    expect(document.querySelector('[data-testid="popup-quick-features-toggle"]')).toBeNull()
    expect(document.querySelector('.features-disclosure-toggle')).toBeNull()
    expect(document.querySelector('.features-disclosure-count')).toBeNull()
    expect(section.classList.contains('is-collapsed')).toBe(false)
    expect(grid.style.display).not.toBe('none')
    expect(grid.querySelectorAll('.feature-card').length).toBeGreaterThan(0)
    expect(patches).not.toHaveBeenCalled()
  })
})
