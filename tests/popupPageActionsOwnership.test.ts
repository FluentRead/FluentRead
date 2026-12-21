/**
 * @file tests/popupPageActionsOwnership.test.ts
 * 文件职责：验证 Popup 页面状态与异步操作归属，防止旧读取、旧页面或旧任务覆盖新状态。
 * 主要内容：以真实页面控制器和受控浏览器端口覆盖翻译/恢复、导航、重复局部请求、失活、配置失效与站点规则。
 * 模块边界：不挂载 Popup 或连接供应商；组件实际生命周期另由组件和生产浏览器验证。
 */
import {afterEach, describe, expect, it, vi} from 'vitest'
import {Config} from '@/src/core/config/model'
import {createPopupPageActions, isSafariSiteAccessDiagnostic, type PopupActiveTab, type PopupPageState} from '@/src/app/popup/pageActions'

function deferred<T=unknown>() {let resolve!: (value:T)=>void,reject!: (error:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject}}
async function settle() {for(let i=0;i<10;i++)await Promise.resolve()}
function setup(pdfEnabled = true, sendRuntime?: (message: {type: string; tabId: number; action: 'fullPage' | 'restore'}) => Promise<unknown>) {
  const cfg=new Config();cfg.on=true;cfg.autoTranslate=false;cfg.alwaysTranslateDomains=[];cfg.disabledExtensionDomains=[]
  const state:PopupPageState={tabId:7,url:'https://example.com/a',domain:'example.com',translated:false,busy:false,savingRule:false}
  let active=true,warning='',thunderbird=false
  const getTab=vi.fn(async():Promise<PopupActiveTab|undefined>=>({id:7,url:'https://example.com/a'})),send=vi.fn(async(_id:number,_message:{type:string;action?:string}):Promise<unknown>=>({status:'success',isTranslated:true})),notice=vi.fn(),close=vi.fn()
  const openPdf=vi.fn(async(_sourceUrl:string):Promise<unknown>=>undefined),persistRule=vi.fn(async():Promise<void>=>undefined),failure=vi.fn(),status=vi.fn()
  const actions=createPopupPageActions({state,config:()=>cfg,active:()=>active,warning:()=>warning,getTab,send,sendRuntime,persistRule,openPdf:pdfEnabled?openPdf:undefined,notice,close,translate:key=>key,onFailure:failure,onStatus:status,get thunderbird(){return thunderbird}})
  return {cfg,state,getTab,send,openPdf,persistRule,notice,close,actions,failure,status,setActive:(value:boolean)=>{active=value},setWarning:(value:string)=>{warning=value},setThunderbird:()=>{thunderbird=true}}
}
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals()})
describe('Popup 来源关闭诊断与读取归属',()=>{
  it.each([undefined,{id:-1}])('当前来源不存在 %j 时立即解释，不发送或转移操作',async tab=>{
    const f=setup();f.getTab.mockResolvedValueOnce(tab);await f.actions.hydrate()
    expect(f.failure).toHaveBeenCalledWith(expect.objectContaining({code:'source-closed',actions:['dismiss']}))
    expect(f.state).toMatchObject({tabId:null,url:'',translated:false});expect(f.send).not.toHaveBeenCalled()
  })
  it.each([['No tab with id: 7.','source-closed'],['No active tab','source-closed'],['temporary tabs lookup failure','unknown'],['Could not establish connection. Receiving end does not exist.','page-unavailable']])('当前读取失败 %s 保持准确分类 %s',async(message,code)=>{
    vi.spyOn(console,'warn').mockImplementation(()=>{});const f=setup();f.getTab.mockRejectedValueOnce(Error(message));await f.actions.hydrate()
    expect(f.failure).toHaveBeenCalledWith(expect.objectContaining({code}));expect(f.send).not.toHaveBeenCalled()
  })
  it.each(['absent','closed','other-error'] as const)('旧读取 %s 晚于新查询时不覆盖新页面',async outcome=>{
    vi.spyOn(console,'warn').mockImplementation(()=>{});const f=setup(),old=deferred<PopupActiveTab|undefined>();f.getTab.mockReturnValueOnce(old.promise);const pending=f.actions.hydrate()
    f.getTab.mockResolvedValueOnce({id:8,url:'https://new.example/'});await f.actions.hydrate()
    if(outcome==='absent')old.resolve(undefined);else old.reject(Error(outcome==='closed'?'No tab with id: 7.':'temporary lookup failure'))
    await pending;expect(f.failure).not.toHaveBeenCalled();expect(f.state.tabId).toBe(8);expect(f.state.translated).toBe(true)
  })
  it.each(['absent','closed','valid'] as const)('旧来源读取 %s 不覆盖其间确认的新命令',async outcome=>{
    const f=setup(),old=deferred<PopupActiveTab|undefined>();f.getTab.mockReturnValueOnce(old.promise);const pending=f.actions.hydrate();await f.actions.toggle()
    if(outcome==='closed')old.reject(Error('No tab with id: 7.'));else old.resolve(outcome==='absent'?undefined:{id:8,url:'https://obsolete.example/'})
    await pending;expect(f.failure).not.toHaveBeenCalled();expect(f.state.tabId).toBe(7);expect(f.state.translated).toBe(true);expect(f.send).toHaveBeenCalledOnce()
  })
  it.each(['absent','closed'] as const)('Popup 退出后晚到的 %s 不产生恢复提示',async outcome=>{
    const f=setup(),old=deferred<PopupActiveTab|undefined>();f.getTab.mockReturnValueOnce(old.promise);const pending=f.actions.hydrate();f.setActive(false)
    if(outcome==='absent')old.resolve(undefined);else old.reject(Error('No tab with id: 7.'));await pending;expect(f.failure).not.toHaveBeenCalled()
  })
  it.each([undefined,'No tab with id: 7.','No active tab','temporary tabs lookup failure'] as const)('翻译时来源读取失败 %s 不把空URL误诊成内部页',async message=>{
    const f=setup();f.state.tabId=null;f.state.url='';if(message)f.getTab.mockRejectedValueOnce(Error(message));else f.getTab.mockResolvedValueOnce(undefined)
    await f.actions.toggle();expect(f.failure).toHaveBeenCalledWith(expect.objectContaining({code:message==='temporary tabs lookup failure'?'unknown':'source-closed'}))
    expect(f.send).not.toHaveBeenCalled();expect(f.state.busy).toBe(false)
  })
  it('空URL内容接收端缺失仍是可刷新页面组件故障，已知内部页才是限制页面',async()=>{
    for(const [url,message,code] of [['','Could not establish connection. Receiving end does not exist.','page-unavailable'],['chrome://extensions','access denied','unsupported-page'],['chrome://extensions','No tab with id: 7.','source-closed']]){
      const f=setup();f.state.url=url;f.getTab.mockResolvedValueOnce({id:7,url});f.send.mockRejectedValueOnce(Error(message));await f.actions.toggle()
      expect(f.failure).toHaveBeenCalledWith(expect.objectContaining({code}));expect(f.state.busy).toBe(false)
    }
  })
  it('Thunderbird 识别邮件协议、about:3pane 与 about:message，仅在 page-unavailable 时提示先打开邮件，并接受同标签页跨协议广播',async()=>{
    for(const url of ['about:3pane','about:message','imap://user@host/fetch>UID>1','mailbox:///var/mail/Inbox?number=1','imap-message://user@host/INBOX#1','mailbox-message://local/Inbox#2','news://news.example/group','snews://news.example/group','nntp://news.example/1']){
      const tb=setup();tb.setThunderbird();tb.state.url=url;tb.getTab.mockResolvedValueOnce({id:7,url});tb.send.mockRejectedValueOnce(Error('Could not establish connection. Receiving end does not exist.'))
      await tb.actions.toggle()
      expect(tb.failure).toHaveBeenCalledWith(expect.objectContaining({code:'page-unavailable'}))
      expect(tb.notice).toHaveBeenLastCalledWith('diagnostics.thunderbird.openEmailFirst','error')
      const browserHost=setup();browserHost.state.url=url;browserHost.getTab.mockResolvedValueOnce({id:7,url});browserHost.send.mockRejectedValueOnce(Error('access denied'))
      await browserHost.actions.toggle()
      expect(browserHost.failure).toHaveBeenCalledWith(expect.objectContaining({code:'unsupported-page'}))
    }
    // 非 page-unavailable 错误（如 about:addons 受限页或网络/服务故障）不得误发“先打开邮件”提示。
    const tbAddons=setup();tbAddons.setThunderbird();tbAddons.state.url='about:addons';tbAddons.getTab.mockResolvedValueOnce({id:7,url:'about:addons'});tbAddons.send.mockRejectedValueOnce(Error('access denied'))
    await tbAddons.actions.toggle()
    expect(tbAddons.failure).toHaveBeenCalledWith(expect.objectContaining({code:'unsupported-page'}))
    expect(tbAddons.notice).not.toHaveBeenCalled()

    const tbNetwork=setup();tbNetwork.setThunderbird();tbNetwork.state.url='about:message';tbNetwork.getTab.mockResolvedValueOnce({id:7,url:'about:message'});tbNetwork.send.mockRejectedValueOnce(Error('Failed to fetch'))
    await tbNetwork.actions.toggle()
    expect(tbNetwork.failure).toHaveBeenCalledWith(expect.objectContaining({code:'network'}))
    expect(tbNetwork.notice).not.toHaveBeenCalled()

    const tbSection=setup();tbSection.setThunderbird();tbSection.state.url='about:message';tbSection.getTab.mockResolvedValueOnce({id:7,url:'about:message'});tbSection.send.mockRejectedValueOnce(Error('Failed to fetch'))
    await tbSection.actions.section()
    expect(tbSection.notice).toHaveBeenLastCalledWith('popup.sectionTranslationUnavailable','error')

    const live=setup();live.setThunderbird();live.state.url='about:3pane';live.getTab.mockResolvedValue({id:7,url:'about:3pane'})
    live.send.mockResolvedValueOnce({status:'success',isTranslated:false,documentToken:'mail-doc-1'})
    await live.actions.hydrate()
    live.actions.receiveStatus(7,'imap://user@host/fetch>UID>1',{isTranslated:true,documentToken:'mail-doc-1',toolbarStatus:'translated'})
    expect(live.state.translated).toBe(true)
    expect(live.status).toHaveBeenLastCalledWith(expect.objectContaining({isTranslated:true,toolbarStatus:'translated'}))
  })
  it('Thunderbird 接收端缺失时经后台按需注入翻译/恢复，无邮件或失败时回退到打开邮件提示或真实诊断',async()=>{
    const sendRuntime=vi.fn()
      .mockResolvedValueOnce({status:'success',isTranslated:true,toolbarStatus:'translating',documentToken:'tb-doc-1'})
      .mockResolvedValueOnce({status:'success',isTranslated:false,toolbarStatus:'idle',documentToken:'tb-doc-1'})
      .mockResolvedValueOnce({status:'failed',isTranslated:false,diagnostic:{code:'no-content',titleKey:'diagnostics.no-content.title',detailKey:'diagnostics.no-content.detail',actions:['dismiss']}})
      .mockResolvedValueOnce({status:'unavailable',reason:'no-displayed-message'})
      .mockRejectedValueOnce(new Error('background disconnected'))
    const tb=setup(true,sendRuntime);tb.setThunderbird();tb.state.url='about:3pane';tb.getTab.mockResolvedValue({id:7,url:'about:3pane'})
    tb.send.mockRejectedValue(new Error('Could not establish connection. Receiving end does not exist.'))

    await tb.actions.toggle()
    expect(sendRuntime).toHaveBeenNthCalledWith(1,{type:'thunderbirdTranslateMessageTab',tabId:7,action:'fullPage'})
    expect(tb.state.translated).toBe(true);expect(tb.notice).not.toHaveBeenCalled();expect(tb.failure).not.toHaveBeenCalled()
    expect(tb.status).toHaveBeenLastCalledWith(expect.objectContaining({isTranslated:true,toolbarStatus:'translating',documentToken:'tb-doc-1'}))

    await tb.actions.toggle()
    expect(sendRuntime).toHaveBeenNthCalledWith(2,{type:'thunderbirdTranslateMessageTab',tabId:7,action:'restore'})
    expect(tb.state.translated).toBe(false);expect(tb.notice).not.toHaveBeenCalled()

    await tb.actions.toggle()
    expect(tb.failure).toHaveBeenLastCalledWith(expect.objectContaining({code:'no-content'}))
    expect(tb.notice).not.toHaveBeenCalled()

    await tb.actions.toggle()
    expect(tb.failure).toHaveBeenLastCalledWith(expect.objectContaining({code:'page-unavailable'}))
    expect(tb.notice).toHaveBeenLastCalledWith('diagnostics.thunderbird.openEmailFirst','error')

    tb.notice.mockClear()
    await tb.actions.toggle()
    expect(tb.failure).toHaveBeenLastCalledWith(expect.objectContaining({code:'page-unavailable'}))
    expect(tb.notice).toHaveBeenLastCalledWith('diagnostics.thunderbird.openEmailFirst','error')

    // 未显式注入 sendRuntime 时自动复用全局 browser.runtime.sendMessage，并保留 runtime 作为调用接收者。
    const runtime: {sendMessage?: (message: unknown) => Promise<unknown>} = {}
    const globalSendMessage=vi.fn(function (this: unknown, _message: unknown) {
      expect(this).toBe(runtime)
      return Promise.resolve({status:'success',isTranslated:true,toolbarStatus:'translating',documentToken:'tb-doc-2'})
    })
    runtime.sendMessage=globalSendMessage
    vi.stubGlobal('browser',{runtime})
    const tbGlobal=setup();tbGlobal.setThunderbird();tbGlobal.state.tabId=9;tbGlobal.state.url='about:3pane';tbGlobal.getTab.mockResolvedValue({id:9,url:'about:3pane'})
    tbGlobal.send.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
    await tbGlobal.actions.toggle()
    expect(globalSendMessage).toHaveBeenCalledWith({type:'thunderbirdTranslateMessageTab',tabId:9,action:'fullPage'})
    expect(tbGlobal.state.translated).toBe(true)
  })
  it('来源读取失败时不借用旧内部页URL归因，也不发送给另一个标签页',async()=>{
    const f=setup();f.state.url='chrome://extensions';f.getTab.mockRejectedValueOnce(Error('temporary lookup failure'));await f.actions.toggle()
    expect(f.failure).toHaveBeenCalledWith(expect.objectContaining({code:'unknown'}));expect(f.send).not.toHaveBeenCalled()
  })
})
describe('Popup 页面状态与操作所有权',()=>{
  it.each(['setDisabled','setAlways'] as const)('does not show a stale %s failure after the popup closes during a tab read',async action=>{
    const f=setup(),tab=deferred<PopupActiveTab>();f.getTab.mockReturnValueOnce(tab.promise);
    const saving=f.actions[action](true);f.setActive(false);tab.reject(new Error('closed popup tab read'));await saving;
    expect(f.notice).not.toHaveBeenCalled();expect(f.persistRule).not.toHaveBeenCalled();expect(f.state.savingRule).toBe(false);
  })
  it('启动状态晚到不能覆盖刚完成的翻译；失败的旧状态也不能回退新结果',async()=>{
    for(const rejected of [false,true]){const {state,actions,send}=setup(),old=deferred();send.mockImplementationOnce(()=>old.promise);const hydrate=actions.hydrate();await settle();await actions.toggle();expect(state.translated).toBe(true);if(rejected)old.reject(Error('old receiver'));else old.resolve({isTranslated:false});await hydrate;expect(state.translated).toBe(true);expect(state.busy).toBe(false)}
  })
  it('较晚查询不能覆盖新查询，失效的查询不安装站点身份或启动消息',async()=>{
    const {state,getTab,actions,send}=setup(),old=deferred<PopupActiveTab>();getTab.mockReturnValueOnce(old.promise);const first=actions.hydrate();getTab.mockResolvedValueOnce({id:0,pendingUrl:'https://sub.example.net/b'});send.mockResolvedValueOnce({isTranslated:true});await actions.hydrate();old.resolve({id:8,url:'https://old.example.org/a'});await first;expect(state).toMatchObject({tabId:0,domain:'sub.example.net',wildcardDomain:'*.example.net',translated:true});expect(send).toHaveBeenCalledTimes(1)
  })
  it.each([undefined,{id:-1},{id:1.5},{id:Infinity}])('无效启动标签页 %j 不发送状态请求',async tab=>{
    const {getTab,actions,send,state}=setup();getTab.mockResolvedValueOnce(tab);await actions.hydrate();expect(send).not.toHaveBeenCalled();expect(state).toMatchObject({tabId:null,domain:'',translated:false})
  })
  it('状态只接受真正布尔值，空 URL 或未安装内容脚本仍保留合法 tab ID',async()=>{
    const {getTab,actions,send,state}=setup();getTab.mockResolvedValueOnce({id:0});send.mockResolvedValueOnce({isTranslated:1});await actions.hydrate();expect(state).toMatchObject({tabId:0,url:'',domain:'',translated:false});getTab.mockResolvedValueOnce({id:0});send.mockRejectedValueOnce(Error('no receiver'));await actions.hydrate();expect(state.tabId).toBe(0);send.mockResolvedValueOnce(undefined);await actions.hydrate();expect(state.translated).toBe(false)
  })
  it('当前查询失败记录诊断；旧查询失败或失活查询不产生诊断',async()=>{
    const {actions,getTab,setActive,send}=setup(),warn=vi.spyOn(console,'warn').mockImplementation(()=>{});getTab.mockRejectedValueOnce(Error('query failed'));await actions.hydrate();expect(warn).toHaveBeenCalledOnce();const old=deferred<PopupActiveTab>();getTab.mockReturnValueOnce(old.promise);const pending=actions.hydrate();actions.invalidate();old.reject(Error('old failure'));await pending;expect(warn).toHaveBeenCalledOnce();setActive(false);await actions.hydrate();expect(send).not.toHaveBeenCalled();expect(getTab).toHaveBeenCalledTimes(2)
  })
  it('失效的状态回复不写入界面',async()=>{
    const {actions,send,state,setActive}=setup(),old=deferred();send.mockReturnValueOnce(old.promise);const pending=actions.hydrate();await settle();setActive(false);old.resolve({isTranslated:true});await pending;expect(state.translated).toBe(false)
  })
  it('翻译、恢复、再翻译使用对应消息，明确回复与缺省回复保持原协议',async()=>{
    const {actions,send,state}=setup();send.mockImplementation(async(_id,message)=>({status:'success',isTranslated:message.action==='fullPage'}));await actions.toggle();await actions.toggle();await actions.toggle();expect(send.mock.calls.map(call=>call[1].action)).toEqual(['fullPage','restore','fullPage']);send.mockResolvedValueOnce({status:'success'});await actions.toggle();expect(state.translated).toBe(false);send.mockResolvedValueOnce({status:'success'});await actions.toggle();expect(state.translated).toBe(true)
  })
  it.each(['inactive','busy','off','disabled'])('%s 时全文和局部操作不查询、不发送、不关闭',async reason=>{
    const {actions,cfg,state,getTab,send,close,setActive}=setup();if(reason==='inactive')setActive(false);if(reason==='busy')state.busy=true;if(reason==='off')cfg.on=false;if(reason==='disabled')cfg.disabledExtensionDomains=['example.com'];await actions.toggle();await actions.section();expect(getTab).not.toHaveBeenCalled();expect(send).not.toHaveBeenCalled();expect(close).not.toHaveBeenCalled()
  })
  it('凭据提醒阻止新翻译和局部；恢复原文不受新凭据缺失影响',async()=>{
    const {actions,notice,setWarning,send,state}=setup();setWarning('missing key');await actions.toggle();await actions.section();expect(notice).toHaveBeenCalledTimes(2);expect(send).not.toHaveBeenCalled();state.translated=true;await actions.toggle();expect(send).toHaveBeenLastCalledWith(7,{type:'contextMenuTranslate',action:'restore'})
  })
  it('等待标签页时立即独占操作，连续局部触发只发一次命令、只关闭一次',async()=>{
    const {actions,getTab,state,send,close}=setup(),pending=deferred<PopupActiveTab>();getTab.mockReturnValueOnce(pending.promise);const first=actions.section();expect(state.busy).toBe(true);await actions.section();await actions.toggle();expect(getTab).toHaveBeenCalledTimes(1);pending.resolve({id:7,url:state.url});await first;expect(send).toHaveBeenCalledTimes(1);expect(close).toHaveBeenCalledOnce();expect(state.busy).toBe(false)
  })
  it('关闭或配置失效后晚查询不再发送翻译；旧完成不能释放新操作',async()=>{
    const {actions,getTab,send,state,close}=setup(),query=deferred<PopupActiveTab>();getTab.mockReturnValueOnce(query.promise);const cancelled=actions.section();actions.invalidate();query.resolve({id:7,url:state.url});await cancelled;expect(send).not.toHaveBeenCalled();const first=deferred(),second=deferred();send.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);const old=actions.toggle();await settle();actions.invalidate();const fresh=actions.section();await settle();first.resolve({status:'success',isTranslated:true});await old;expect(state.busy).toBe(true);expect(state.translated).toBe(false);second.resolve({status:'success'});await fresh;expect(close).toHaveBeenCalledOnce();expect(state.busy).toBe(false)
  })
  it('页面切换先读取新真值，不把旧恢复操作交给另一个标签页或同 ID 新 URL',async()=>{
    for(const tab of [{id:8,url:'https://example.net/b'},{id:7,pendingUrl:'https://example.org/new'}]){const {actions,state,getTab,send}=setup();state.translated=true;getTab.mockResolvedValue(tab);send.mockResolvedValue({isTranslated:false});await actions.toggle();expect(send.mock.calls.map(call=>call[1].type)).toEqual(['getFullPageTranslationState']);expect(state.tabId).toBe(tab.id);expect(state.translated).toBe(false);expect(state.busy).toBe(false)}
  })
  it('还未读取首屏标签页时可绑定实际页面，tab 0 合法',async()=>{
    const {actions,state,getTab,send}=setup();state.tabId=null;getTab.mockResolvedValueOnce({id:0,url:'https://example.com/a'});await actions.toggle();expect(send).toHaveBeenCalledWith(0,{type:'contextMenuTranslate',action:'fullPage'});expect(state.tabId).toBe(0)
  })
  it('无 URL 的同标签页仍可恢复；规则同步回调使页面失活时不启动翻译',async()=>{
    const {actions,state,getTab,send,cfg,setActive}=setup();state.url='';getTab.mockResolvedValueOnce({id:7});await actions.toggle();expect(send).toHaveBeenCalledOnce();send.mockClear();state.domain='example.com';state.url='https://example.com/a';const leave=vi.fn(()=>setActive(false));Object.defineProperty(cfg,'alwaysTranslateDomains',{get:()=>[],set:leave});await actions.setAlways(true);expect(leave).toHaveBeenCalledOnce();expect(send).not.toHaveBeenCalled()
  })
  it.each(['invalid-tab','query-error','message-error','empty','failed'])('%s 拒绝成功状态并释放执行锁；局部失败保持窗口',async failure=>{
    const {actions,getTab,send,state,close,notice}=setup();const configure=()=>{if(failure==='invalid-tab')getTab.mockResolvedValueOnce(undefined);if(failure==='query-error')getTab.mockRejectedValueOnce(Error('query'));if(failure==='message-error')send.mockRejectedValueOnce(Error('receiver'));if(failure==='empty')send.mockResolvedValueOnce(undefined);if(failure==='failed')send.mockResolvedValueOnce({status:'disabled'})};configure();await actions.toggle();expect(state.translated).toBe(false);expect(state.busy).toBe(false);expect(notice).toHaveBeenLastCalledWith('当前页面暂不支持翻译，请刷新后重试','error');configure();await actions.section();expect(close).not.toHaveBeenCalled();expect(notice).toHaveBeenLastCalledWith('popup.sectionTranslationUnavailable','error')
  })
  it('已经发送的旧成功或失败回复在失活后不关闭、不提示、不写状态',async()=>{
    for(const rejected of [false,true]){const {actions,send,setActive,notice,close,state}=setup(),old=deferred();send.mockReturnValueOnce(old.promise);const pending=actions.section();await settle();setActive(false);actions.invalidate();if(rejected)old.reject(Error('old'));else old.resolve({status:'success'});await pending;expect(close).not.toHaveBeenCalled();expect(notice).not.toHaveBeenCalled();expect(state.busy).toBe(false)}
  })
})
describe('Popup 原生在线 PDF 阅读入口',()=>{
  function bindPdf(value = 'https://arxiv.org/pdf/1706.03762') {
    const fixture=setup();fixture.state.url=value;fixture.state.domain='arxiv.org';fixture.getTab.mockResolvedValue({id:7,url:value});return fixture
  }
  it('读取 PDF 标签页只绑定身份，不发送无法注入查看器的状态请求',async()=>{
    const {actions,state,send,openPdf}=bindPdf();state.translated=true;await actions.hydrate();expect(state).toMatchObject({tabId:7,url:'https://arxiv.org/pdf/1706.03762',domain:'arxiv.org',translated:false});expect(send).not.toHaveBeenCalled();expect(openPdf).not.toHaveBeenCalled()
  })
  it('全文和局部入口打开同一 PDF 原文阅读器；缺翻译凭据不妨碍打开阅读',async()=>{
    const {actions,state,send,openPdf,notice,close,setWarning}=bindPdf();setWarning('missing key');await actions.toggle();await actions.section();expect(openPdf.mock.calls).toEqual([[state.url],[state.url]]);expect(send).not.toHaveBeenCalled();expect(notice).not.toHaveBeenCalled();expect(close).toHaveBeenCalledTimes(2);expect(state.translated).toBe(false);expect(state.busy).toBe(false)
  })
  it('首屏身份尚未读回也先验证实际 PDF 标签页，再绕过凭据提醒',async()=>{
    const {actions,state,getTab,send,openPdf,setWarning}=setup();state.tabId=null;state.url='';setWarning('missing key');getTab.mockResolvedValue({id:0,url:'https://example.com/book.pdf?download=1'});await actions.toggle();expect(openPdf).toHaveBeenCalledWith('https://example.com/book.pdf?download=1');expect(send).not.toHaveBeenCalled();expect(state.tabId).toBe(0)
  })
  it('失活或配置失效后晚标签页查询不再打开阅读器',async()=>{
    const {actions,getTab,openPdf,close}=bindPdf(),query=deferred<PopupActiveTab>();getTab.mockReturnValueOnce(query.promise);const pending=actions.toggle();actions.invalidate();query.resolve({id:7,url:'https://arxiv.org/pdf/1706.03762'});await pending;expect(openPdf).not.toHaveBeenCalled();expect(close).not.toHaveBeenCalled()
  })
  it('导航到另一份 PDF 先刷新身份，旧操作不打开新文档',async()=>{
    const {actions,state,getTab,openPdf,send}=bindPdf();getTab.mockResolvedValue({id:7,pendingUrl:'https://example.net/new.pdf'});await actions.toggle();expect(openPdf).not.toHaveBeenCalled();expect(send).not.toHaveBeenCalled();expect(state.url).toBe('https://example.net/new.pdf');expect(state.busy).toBe(false);await actions.toggle();expect(openPdf).toHaveBeenCalledWith('https://example.net/new.pdf')
  })
  it('迟到的 PDF 创建不能关闭已失效的 Popup 或释放新操作',async()=>{
    const {actions,state,openPdf,close}=bindPdf(),first=deferred(),second=deferred();openPdf.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);const old=actions.toggle();await settle();actions.invalidate();const fresh=actions.section();await settle();first.resolve({});await old;expect(close).not.toHaveBeenCalled();expect(state.busy).toBe(true);second.resolve({});await fresh;expect(close).toHaveBeenCalledOnce();expect(state.busy).toBe(false);expect(state.translated).toBe(false)
  })
  it('创建失败释放操作锁并可重试，原 PDF 不会被标记为已翻译',async()=>{
    const {actions,state,openPdf,notice,close}=bindPdf();openPdf.mockRejectedValueOnce(Error('create failed'));await actions.toggle();expect(notice).toHaveBeenLastCalledWith('当前页面暂不支持翻译，请刷新后重试','error');expect(state).toMatchObject({busy:false,translated:false});expect(close).not.toHaveBeenCalled();await actions.toggle();expect(close).toHaveBeenCalledOnce();expect(openPdf).toHaveBeenCalledTimes(2)
  })
  it('没有 PDF 阅读端口的适配器继续使用原翻译协议',async()=>{
    const {actions,state,getTab,send,openPdf}=setup(false);state.url='https://example.com/book.pdf';getTab.mockResolvedValue({id:7,url:state.url});await actions.hydrate();await actions.toggle();expect(send.mock.calls.map(call=>call[1].type)).toEqual(['getFullPageTranslationState','contextMenuTranslate']);expect(openPdf).not.toHaveBeenCalled()
  })
})
describe('Popup 站点规则与即时翻译',()=>{
  it.each(['always','disabled'] as const)('%s 写前复验当前标签页，未收到导航事件也不能误改旧网站',async kind=>{
    for(const tab of [{id:8,url:'https://example.net/b'},{id:7,pendingUrl:'https://example.net/new'}]) {
      const {actions,cfg,getTab,state,persistRule,send}=setup();getTab.mockResolvedValue(tab)
      await (kind==='always'?actions.setAlways(true):actions.setDisabled(true))
      expect(cfg.alwaysTranslateDomains).toEqual([]);expect(cfg.disabledExtensionDomains).toEqual([]);expect(persistRule).not.toHaveBeenCalled()
      expect(send.mock.calls.map(call=>call[1].type)).toEqual(['getFullPageTranslationState']);expect(state.domain).toBe('example.net');expect(state.savingRule).toBe(false)
    }
  })
  it.each(['always','disabled'] as const)('%s 查询失败或失活不保存规则，当前查询失败有真实反馈',async kind=>{
    const {actions,getTab,persistRule,notice,cfg,setActive}=setup(),run=()=>kind==='always'?actions.setAlways(true):actions.setDisabled(true)
    getTab.mockRejectedValueOnce(Error('query'));await run();expect(notice).toHaveBeenLastCalledWith('无法读取当前网站，请重试','error');expect(persistRule).not.toHaveBeenCalled()
    notice.mockClear();const query=deferred<PopupActiveTab>();getTab.mockReturnValueOnce(query.promise);const pending=run();setActive(false);query.resolve({id:7,url:'https://example.com/a'});await pending
    expect(notice).not.toHaveBeenCalled();expect(persistRule).not.toHaveBeenCalled();expect(cfg.alwaysTranslateDomains).toEqual([]);expect(cfg.disabledExtensionDomains).toEqual([])
  })
  it('规则保存期间独占按钮并等待后台确认；确认前不启动即时翻译或声称成功',async()=>{
    const {actions,persistRule,state,send,notice,getTab,close}=setup(),commit=deferred<void>();persistRule.mockReturnValueOnce(commit.promise)
    const pending=actions.setAlways(true);await settle();expect(state.savingRule).toBe(true);expect(persistRule).toHaveBeenCalledWith({alwaysTranslateDomains:['example.com']});expect(send).not.toHaveBeenCalled();expect(notice).not.toHaveBeenCalled()
    await actions.setAlways(false);await actions.setDisabled(true);await actions.toggle();await actions.section();expect(getTab).toHaveBeenCalledOnce();expect(send).not.toHaveBeenCalled();expect(close).not.toHaveBeenCalled();commit.resolve();await pending
    expect(state.savingRule).toBe(false);expect(send).toHaveBeenCalledOnce();expect(notice).toHaveBeenLastCalledWith('已开启 example.com 的始终翻译')
  })
  it('验证实际页面期间配置失效不能继续修改规则',async()=>{
    const {actions,getTab,state,persistRule,cfg}=setup(),query=deferred<PopupActiveTab>();getTab.mockReturnValueOnce(query.promise);const pending=actions.setAlways(true);actions.invalidate();query.resolve({id:7,url:'https://example.com/a'});await pending
    expect(persistRule).not.toHaveBeenCalled();expect(cfg.alwaysTranslateDomains).toEqual([]);expect(state.savingRule).toBe(false)
  })
  it.each(['always','disabled'] as const)('%s 保存失败释放规则锁，不发送翻译或显示成功；离开后旧失败不提示',async kind=>{
    const {actions,persistRule,state,notice,send,setActive}=setup(),run=()=>kind==='always'?actions.setAlways(true):actions.setDisabled(true)
    persistRule.mockRejectedValueOnce(Error('storage unavailable'));await run();expect(state.savingRule).toBe(false);expect(send).not.toHaveBeenCalled();expect(notice).toHaveBeenLastCalledWith('未能保存 example.com 的网站设置，请重试','error')
    notice.mockClear();const commit=deferred<void>();persistRule.mockReturnValueOnce(commit.promise);const pending=run();await settle();setActive(false);commit.reject(Error('old failure'));await pending;expect(notice).not.toHaveBeenCalled();expect(state.savingRule).toBe(false)
  })
  it('导航后旧规则确认不提示、不翻译，也不能释放新网站的保存锁',async()=>{
    const {actions,persistRule,state,getTab,send,notice}=setup(),first=deferred<void>(),second=deferred<void>();persistRule.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const old=actions.setAlways(true);await settle();getTab.mockResolvedValue({id:7,url:'https://example.net/b'});await actions.hydrate();send.mockClear();const fresh=actions.setDisabled(true);await settle()
    first.resolve();await old;expect(state.savingRule).toBe(true);expect(send).not.toHaveBeenCalled();expect(notice).not.toHaveBeenCalled();second.resolve();await fresh
    expect(state.savingRule).toBe(false);expect(notice).toHaveBeenLastCalledWith('已在 example.net 禁用扩展')
  })
  it('失活再激活释放保存锁，旧确认不能占用新会话或显示旧成功',async()=>{
    const {actions,persistRule,state,notice,setActive}=setup(),first=deferred<void>(),second=deferred<void>();persistRule.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const old=actions.setAlways(true);await settle();setActive(false);actions.invalidate();expect(state.savingRule).toBe(false);setActive(true);const fresh=actions.setDisabled(true);await settle()
    first.resolve();await old;expect(state.savingRule).toBe(true);expect(notice).not.toHaveBeenCalled();second.resolve();await fresh;expect(state.savingRule).toBe(false);expect(notice).toHaveBeenLastCalledWith('已在 example.com 禁用扩展')
  })
  it('等待保存期间规则被外部撤销不显示旧成功；禁用优先且保留始终翻译偏好',async()=>{
    const {actions,persistRule,state,notice,send,cfg}=setup(),commit=deferred<void>();persistRule.mockReturnValueOnce(commit.promise);const pending=actions.setAlways(true);await settle();cfg.alwaysTranslateDomains=[];commit.resolve();await pending
    expect(notice).not.toHaveBeenCalled();expect(send).not.toHaveBeenCalled();expect(state.savingRule).toBe(false)
    cfg.alwaysTranslateDomains=['example.com'];await actions.setDisabled(true);expect(cfg.alwaysTranslateDomains).toEqual(['example.com']);expect(state.translated).toBe(false);expect(persistRule).toHaveBeenLastCalledWith({disabledExtensionDomains:['example.com']})
  })
  it('规则启停只修改本站，保留其它网站；旧保存回复不借用外部替换的页面身份',async()=>{
    const {actions,cfg}=setup();cfg.alwaysTranslateDomains=['example.net'];cfg.disabledExtensionDomains=['example.org'];await actions.setAlways(true);await actions.setAlways(false);await actions.setDisabled(true);await actions.setDisabled(false)
    expect(cfg.alwaysTranslateDomains).toEqual(['example.net']);expect(cfg.disabledExtensionDomains).toEqual(['example.org'])
    for(const identity of [{tabId:8},{url:'https://example.com/b'},{domain:'example.net'}]) {
      const fixture=setup(),commit=deferred<void>();fixture.persistRule.mockReturnValueOnce(commit.promise);const pending=fixture.actions.setDisabled(true);await settle();Object.assign(fixture.state,identity);commit.resolve();await pending
      expect(fixture.notice).not.toHaveBeenCalled();expect(fixture.state.savingRule).toBe(false)
    }
  })
  it('保存期间禁用本站后不执行即时翻译；规则重复启用不会重发已完成的全文翻译',async()=>{
    const {actions,persistRule,state,notice,send,cfg}=setup(),commit=deferred<void>();persistRule.mockReturnValueOnce(commit.promise);const pending=actions.setAlways(true);await settle();cfg.disabledExtensionDomains=['example.com'];commit.resolve();await pending
    expect(notice).toHaveBeenLastCalledWith('已保存 example.com，恢复扩展后生效');expect(send).not.toHaveBeenCalled();cfg.disabledExtensionDomains=[];state.translated=true;await actions.setAlways(true);expect(send).not.toHaveBeenCalled();expect(notice).toHaveBeenLastCalledWith('已开启 example.com 的始终翻译')
  })
  it('启用、重复启用、停用规则不产生重复域名；停用不执行恢复',async()=>{
    const {actions,cfg,send,state,notice}=setup();await actions.setAlways(true);await actions.setAlways(true);expect(cfg.alwaysTranslateDomains).toEqual(['example.com']);expect(state.translated).toBe(true);send.mockClear();await actions.setAlways(false);expect(cfg.alwaysTranslateDomains).toEqual([]);expect(send).not.toHaveBeenCalled();expect(notice).toHaveBeenLastCalledWith('已关闭 example.com 的始终翻译，当前网页保持不变')
  })
  it('旧协议缺省/明确 false 状态与当前发送失败分别展示保存结果',async()=>{
    const {actions,send,state,notice}=setup();send.mockResolvedValueOnce({status:'success'});await actions.setAlways(true);expect(state.translated).toBe(true);state.translated=false;send.mockResolvedValueOnce({status:'success',isTranslated:false});await actions.setAlways(true);expect(state.translated).toBe(false);send.mockRejectedValueOnce(Error('no receiver'));await actions.setAlways(true);expect(notice).toHaveBeenLastCalledWith('已保存 example.com，当前网页请刷新后重试','error')
  })
  it.each(['inactive','busy','no-domain','no-tab','invalid'])('%s 时站点规则操作不修改配置或启动翻译',async reason=>{
    const {actions,cfg,state,send,setActive}=setup();if(reason==='inactive')setActive(false);if(reason==='busy')state.busy=true;if(reason==='no-domain')state.domain='';if(reason==='no-tab')state.tabId=null;await actions.setAlways(reason==='invalid'?'true' as never:true);if(reason!=='busy')await actions.setDisabled(reason==='invalid'?'true' as never:true);expect(cfg.alwaysTranslateDomains).toEqual([]);expect(cfg.disabledExtensionDomains).toEqual([]);expect(send).not.toHaveBeenCalled()
  })
  it('全局自动翻译和站点禁用不接受启用规则；插件关闭或缺凭据时保存而不执行',async()=>{
    const {actions,cfg,send,notice,setWarning}=setup();cfg.autoTranslate=true;await actions.setAlways(true);expect(notice).toHaveBeenLastCalledWith('所有网站自动翻译已开启，请在完整设置中关闭全局开关');cfg.autoTranslate=false;cfg.disabledExtensionDomains=['example.com'];await actions.setAlways(true);expect(notice).toHaveBeenLastCalledWith('当前已在 example.com 禁用扩展，请先恢复扩展');cfg.disabledExtensionDomains=[];cfg.on=false;await actions.setAlways(true);expect(notice).toHaveBeenLastCalledWith('已保存 example.com，启动插件后生效');cfg.on=true;setWarning('key');await actions.setAlways(true);expect(notice).toHaveBeenLastCalledWith('已保存 example.com；key','error');expect(send).not.toHaveBeenCalled()
  })
  it('站点禁用后旧任务不能重新标记成功，启停只修改本站且不发覆盖命令',async()=>{
    const {actions,cfg,state,send}=setup(),pending=deferred();send.mockReturnValueOnce(pending.promise);const old=actions.toggle();await settle();await actions.setDisabled(true);await actions.setDisabled(true);expect(cfg.disabledExtensionDomains).toEqual(['example.com']);expect(state.busy).toBe(false);expect(state.translated).toBe(false);pending.resolve({status:'success',isTranslated:true});await old;expect(state.translated).toBe(false);await actions.setDisabled(false);expect(cfg.disabledExtensionDomains).toEqual([]);expect(send).toHaveBeenCalledTimes(1)
  })
  it('外部移除规则后旧即时翻译回复不声称规则已经开启',async()=>{
    const {actions,cfg,state,send,notice}=setup(),pending=deferred();send.mockReturnValueOnce(pending.promise);const old=actions.setAlways(true);await settle();cfg.alwaysTranslateDomains=[];pending.resolve({status:'success',isTranslated:true});await old;expect(state.translated).toBe(false);expect(notice).not.toHaveBeenCalled()
  })
  it('子域名排除核心流程：*.linux.do 开启时在 cdk.linux.do 关闭自动翻译仅添加精确排除，不删除 *.linux.do',async()=>{
    const f=setup()
    f.cfg.alwaysTranslateDomains=['*.linux.do']
    f.cfg.neverAutoTranslateDomains=[]
    f.getTab.mockResolvedValue({id:7,url:'https://cdk.linux.do/claim'})
    await f.actions.hydrate()
    expect(f.state.domain).toBe('cdk.linux.do')
    expect(f.state.wildcardDomain).toBe('*.linux.do')

    // 精确作用域下关闭自动翻译 -> 添加 cdk.linux.do 到 neverAutoTranslateDomains，保留 *.linux.do
    await f.actions.setAlways(false,'cdk.linux.do')
    expect(f.cfg.alwaysTranslateDomains).toEqual(['*.linux.do'])
    expect(f.cfg.neverAutoTranslateDomains).toEqual(['cdk.linux.do'])
    expect(f.persistRule).toHaveBeenLastCalledWith({neverAutoTranslateDomains:['cdk.linux.do']})

    // 取消精确排除 -> 移出 neverAutoTranslateDomains，*.linux.do 重新生效
    await f.actions.setNeverAutoTranslate(false,'cdk.linux.do')
    expect(f.cfg.neverAutoTranslateDomains).toEqual([])
    expect(f.cfg.alwaysTranslateDomains).toEqual(['*.linux.do'])

    // 点击不自动翻译 -> 同理仅排除 cdk.linux.do，同时移除同名 exact always（若存在）而不动 *.linux.do
    f.cfg.alwaysTranslateDomains=['*.linux.do','cdk.linux.do']
    await f.actions.setNeverAutoTranslate(true,'cdk.linux.do')
    expect(f.cfg.alwaysTranslateDomains).toEqual(['*.linux.do'])
    expect(f.cfg.neverAutoTranslateDomains).toEqual(['cdk.linux.do'])

    // 切换到 *.linux.do 作用域后关闭始终翻译 -> 移出 *.linux.do
    f.cfg.neverAutoTranslateDomains=[]
    await f.actions.setAlways(false,'*.linux.do')
    expect(f.cfg.alwaysTranslateDomains).toEqual([])
  })
  it('通配禁用规则在子域名页面点击恢复扩展时能移除命中的通配规则',async()=>{
    const f=setup()
    f.cfg.disabledExtensionDomains=['*.linux.do']
    f.getTab.mockResolvedValue({id:7,url:'https://cdk.linux.do/claim'})
    await f.actions.hydrate()
    await f.actions.setDisabled(false,'cdk.linux.do')
    expect(f.cfg.disabledExtensionDomains).toEqual([])
    expect(f.persistRule).toHaveBeenLastCalledWith({disabledExtensionDomains:[]})
  })
  it('全局自动翻译开启且被 *.linux.do 排除时，在精确作用域开启 cdk.linux.do 仅写入精确始终翻译，不删除 *.linux.do',async()=>{
    const f=setup()
    f.cfg.autoTranslate=true
    f.cfg.alwaysTranslateDomains=[]
    f.cfg.neverAutoTranslateDomains=['*.linux.do']
    f.getTab.mockResolvedValue({id:7,url:'https://cdk.linux.do/claim'})
    f.send.mockResolvedValueOnce({status:'success',isTranslated:false})
    await f.actions.hydrate()
    await f.actions.setAlways(true,'cdk.linux.do')
    expect(f.cfg.neverAutoTranslateDomains).toEqual(['*.linux.do'])
    expect(f.cfg.alwaysTranslateDomains).toEqual(['cdk.linux.do'])
    expect(f.persistRule).toHaveBeenLastCalledWith({alwaysTranslateDomains:['cdk.linux.do']})
    expect(f.send).toHaveBeenLastCalledWith(7,{type:'contextMenuTranslate',action:'fullPage'})
  })
  it('关闭通配 *.linux.do 时，即使存在更精确的子域规则 cdk.linux.do 也不误写 *.linux.do 到排除名单',async()=>{
    const f=setup()
    f.cfg.autoTranslate=false
    f.cfg.alwaysTranslateDomains=['*.linux.do','cdk.linux.do']
    f.cfg.neverAutoTranslateDomains=[]
    f.getTab.mockResolvedValue({id:7,url:'https://cdk.linux.do/claim'})
    await f.actions.hydrate()
    await f.actions.setAlways(false,'*.linux.do')
    expect(f.cfg.alwaysTranslateDomains).toEqual(['cdk.linux.do'])
    expect(f.cfg.neverAutoTranslateDomains).toEqual([])
    expect(f.persistRule).toHaveBeenLastCalledWith({alwaysTranslateDomains:['cdk.linux.do']})
  })
  it('覆盖 setDisabled/setNeverAutoTranslate/setAlways 的所有边界分支（无命中回退、守卫、失效、持久化失败与全局自动取消排除）',async()=>{
    // 1. setDisabled(false) 在名单既无精确项也无通配命中时回退 task.pattern
    const f1=setup()
    f1.cfg.disabledExtensionDomains=[]
    await f1.actions.setDisabled(false,'example.com')
    expect(f1.notice).toHaveBeenLastCalledWith('已恢复 example.com 的扩展')

    // 2. setNeverAutoTranslate 守卫：面板失活直接返回
    const f2=setup()
    f2.setActive(false)
    await f2.actions.setNeverAutoTranslate(true)
    expect(f2.persistRule).not.toHaveBeenCalled()

    // 3. setNeverAutoTranslate 在等待 getTab 期间失效直接返回
    const f3=setup()
    const pendingTab=deferred<PopupActiveTab>()
    f3.getTab.mockReturnValueOnce(pendingTab.promise)
    const pendingNever=f3.actions.setNeverAutoTranslate(true)
    await settle()
    f3.actions.invalidate()
    pendingTab.resolve({id:7,url:'https://example.com/a'})
    await pendingNever
    expect(f3.persistRule).not.toHaveBeenCalled()

    // 4. setNeverAutoTranslate 在站点已禁用时提示先恢复扩展
    const f4=setup()
    f4.cfg.disabledExtensionDomains=['example.com']
    await f4.actions.setNeverAutoTranslate(true)
    expect(f4.notice).toHaveBeenLastCalledWith('当前已在 example.com 禁用扩展，请先恢复扩展')

    // 5. setNeverAutoTranslate(true) 规则已存在时幂等保存，且 persistRule 失败时不发成功通知
    const f5=setup()
    f5.cfg.neverAutoTranslateDomains=['example.com']
    await f5.actions.setNeverAutoTranslate(true,'example.com')
    expect(f5.cfg.neverAutoTranslateDomains).toEqual(['example.com'])
    expect(f5.notice).toHaveBeenLastCalledWith('已排除 example.com 的自动翻译，仍可手动翻译')
    f5.persistRule.mockRejectedValueOnce(new Error('save failed'))
    await f5.actions.setNeverAutoTranslate(true,'example.com')
    expect(f5.notice).toHaveBeenLastCalledWith('未能保存 example.com 的网站设置，请重试','error')

    // 6. setNeverAutoTranslate(false)：移出命中的父域通配规则 *.linux.do、无命中时回退 pattern、保存失败返回
    const f6=setup()
    f6.cfg.neverAutoTranslateDomains=['*.linux.do']
    f6.getTab.mockResolvedValue({id:7,url:'https://cdk.linux.do/claim'})
    await f6.actions.hydrate()
    await f6.actions.setNeverAutoTranslate(false,'cdk.linux.do')
    expect(f6.cfg.neverAutoTranslateDomains).toEqual([])
    expect(f6.notice).toHaveBeenLastCalledWith('已取消 *.linux.do 的不自动翻译规则')
    await f6.actions.setNeverAutoTranslate(false,'cdk.linux.do')
    expect(f6.notice).toHaveBeenLastCalledWith('已取消 cdk.linux.do 的不自动翻译规则')
    f6.persistRule.mockRejectedValueOnce(new Error('save failed'))
    await f6.actions.setNeverAutoTranslate(false,'cdk.linux.do')
    expect(f6.notice).toHaveBeenLastCalledWith('未能保存 cdk.linux.do 的网站设置，请重试','error')

    // 7. setNeverAutoTranslate 在 getTab 抛错时，活跃则提示，失活则静默
    const f7=setup()
    f7.getTab.mockRejectedValueOnce(new Error('tab gone'))
    await f7.actions.setNeverAutoTranslate(true)
    expect(f7.notice).toHaveBeenLastCalledWith('无法读取当前网站，请重试','error')
    const pendingErr=deferred<PopupActiveTab>()
    f7.getTab.mockReturnValueOnce(pendingErr.promise)
    f7.notice.mockClear()
    const runErr=f7.actions.setNeverAutoTranslate(true)
    await settle()
    f7.setActive(false)
    pendingErr.reject(new Error('late tab error'))
    await runErr
    expect(f7.notice).not.toHaveBeenCalled()

    // 8. 全局自动翻译开启且单站被排除时，setAlways(true) 仅移出 neverAutoTranslateDomains 而无需写入 alwaysTranslateDomains
    const f8=setup()
    f8.cfg.autoTranslate=true
    f8.cfg.alwaysTranslateDomains=[]
    f8.cfg.neverAutoTranslateDomains=['cdk.linux.do']
    f8.getTab.mockResolvedValue({id:7,url:'https://cdk.linux.do/claim'})
    await f8.actions.hydrate()
    await f8.actions.setAlways(true,'cdk.linux.do')
    expect(f8.cfg.neverAutoTranslateDomains).toEqual([])
    expect(f8.cfg.alwaysTranslateDomains).toEqual([])
    expect(f8.persistRule).toHaveBeenLastCalledWith({neverAutoTranslateDomains:[]})

    // 8b. 通配 *.linux.do 开启且子域被精确排除时，setAlways(true, 'cdk.linux.do') 仅移出排除项，不重复写入精确 always
    const f8b=setup()
    f8b.cfg.autoTranslate=false
    f8b.cfg.alwaysTranslateDomains=['*.linux.do']
    f8b.cfg.neverAutoTranslateDomains=['cdk.linux.do']
    f8b.getTab.mockResolvedValue({id:7,url:'https://cdk.linux.do/claim'})
    await f8b.actions.hydrate()
    await f8b.actions.setAlways(true,'cdk.linux.do')
    expect(f8b.cfg.neverAutoTranslateDomains).toEqual([])
    expect(f8b.cfg.alwaysTranslateDomains).toEqual(['*.linux.do'])
    expect(f8b.persistRule).toHaveBeenLastCalledWith({neverAutoTranslateDomains:[]})

    // 9. setAlways(false) 在同时存在 *.linux.do 与精确 cdk.linux.do 时，移出精确 always 并写入 never；以及两路保存失败回退
    const f9=setup()
    f9.cfg.autoTranslate=false
    f9.cfg.alwaysTranslateDomains=['*.linux.do','cdk.linux.do']
    f9.cfg.neverAutoTranslateDomains=[]
    f9.getTab.mockResolvedValue({id:7,url:'https://cdk.linux.do/claim'})
    await f9.actions.hydrate()
    await f9.actions.setAlways(false,'cdk.linux.do')
    expect(f9.cfg.alwaysTranslateDomains).toEqual(['*.linux.do'])
    expect(f9.cfg.neverAutoTranslateDomains).toEqual(['cdk.linux.do'])
    expect(f9.persistRule).toHaveBeenLastCalledWith({alwaysTranslateDomains:['*.linux.do'],neverAutoTranslateDomains:['cdk.linux.do']})

    f9.cfg.neverAutoTranslateDomains=[]
    f9.persistRule.mockRejectedValueOnce(new Error('save failed'))
    await f9.actions.setAlways(false,'cdk.linux.do')
    expect(f9.notice).toHaveBeenLastCalledWith('未能保存 cdk.linux.do 的网站设置，请重试','error')

    f9.cfg.alwaysTranslateDomains=['cdk.linux.do']
    f9.cfg.neverAutoTranslateDomains=[]
    f9.persistRule.mockRejectedValueOnce(new Error('save failed'))
    await f9.actions.setAlways(false,'cdk.linux.do')
    expect(f9.notice).toHaveBeenLastCalledWith('未能保存 cdk.linux.do 的网站设置，请重试','error')

    // 10. setAutoTranslateMode 全分支覆盖（always/never/default 原子清除、幂等无操作、禁用守卫、失活/失效、保存与读取失败）
    const f10=setup()
    await f10.actions.setAutoTranslateMode('always','example.com')
    expect(f10.cfg.alwaysTranslateDomains).toEqual(['example.com'])
    await f10.actions.setAutoTranslateMode('never','example.com')
    expect(f10.cfg.alwaysTranslateDomains).toEqual([])
    expect(f10.cfg.neverAutoTranslateDomains).toEqual(['example.com'])
    await f10.actions.setAutoTranslateMode('default','example.com')
    expect(f10.cfg.alwaysTranslateDomains).toEqual([])
    expect(f10.cfg.neverAutoTranslateDomains).toEqual([])
    expect(f10.notice).toHaveBeenLastCalledWith('已恢复 example.com 的默认自动翻译规则')

    // 已为 default 时再次设置 default 不触发多余持久化
    f10.persistRule.mockClear()
    await f10.actions.setAutoTranslateMode('default','example.com')
    expect(f10.persistRule).not.toHaveBeenCalled()

    // 同时存在 always 与 never 脏数据时一次原子清除，保存失败不报成功
    f10.cfg.alwaysTranslateDomains=['example.com']
    f10.cfg.neverAutoTranslateDomains=['example.com']
    f10.persistRule.mockRejectedValueOnce(new Error('save failed'))
    await f10.actions.setAutoTranslateMode('default','example.com')
    expect(f10.notice).toHaveBeenLastCalledWith('未能保存 example.com 的网站设置，请重试','error')

    // 站点已禁用时阻止切换为 default 并提示先恢复扩展
    f10.cfg.disabledExtensionDomains=['example.com']
    await f10.actions.setAutoTranslateMode('default','example.com')
    expect(f10.notice).toHaveBeenLastCalledWith('当前已在 example.com 禁用扩展，请先恢复扩展')
    f10.cfg.disabledExtensionDomains=[]

    // getTab 失败（活跃提示、失活静默）、等待期间失效与面板失活守卫
    f10.getTab.mockRejectedValueOnce(new Error('tab gone'))
    await f10.actions.setAutoTranslateMode('default','example.com')
    expect(f10.notice).toHaveBeenLastCalledWith('无法读取当前网站，请重试','error')

    const pendingDefaultTab=deferred<PopupActiveTab>()
    f10.getTab.mockReturnValueOnce(pendingDefaultTab.promise)
    const runDefaultInvalidated=f10.actions.setAutoTranslateMode('default','example.com')
    await settle()
    f10.actions.invalidate()
    pendingDefaultTab.resolve({id:7,url:'https://example.com/a'})
    await runDefaultInvalidated

    const pendingDefaultErr=deferred<PopupActiveTab>()
    f10.getTab.mockReturnValueOnce(pendingDefaultErr.promise)
    f10.notice.mockClear()
    const runDefaultErr=f10.actions.setAutoTranslateMode('default','example.com')
    await settle()
    f10.setActive(false)
    pendingDefaultErr.reject(new Error('late tab error'))
    await runDefaultErr
    expect(f10.notice).not.toHaveBeenCalled()

    await f10.actions.setAutoTranslateMode('default','example.com')
  })
})

it('restores an already translated page before retry and drops a PDF-open completion after the popup loses ownership',async()=>{
  const f=setup();f.state.translated=true;f.send.mockResolvedValueOnce({status:'success',isTranslated:false}).mockResolvedValueOnce({status:'success',isTranslated:true});await f.actions.retry();expect(f.send.mock.calls.map(call=>call[1].action)).toEqual(['restore','fullPage']);
  const pending=deferred();f.openPdf.mockReturnValueOnce(pending.promise);f.state.url='https://paper.example/a.pdf';f.getTab.mockResolvedValueOnce({id:7,url:f.state.url});const opening=f.actions.toggle();await settle();expect(f.openPdf).toHaveBeenCalledWith(f.state.url);f.actions.invalidate();pending.resolve(undefined);await opening;expect(f.close).not.toHaveBeenCalled();
})

it('retries an untranslated page directly without an unnecessary restore',async()=>{
  const f=setup();await f.actions.retry();expect(f.send).toHaveBeenCalledWith(7,{type:'contextMenuTranslate',action:'fullPage'});expect(f.send).toHaveBeenCalledOnce();
})

it('identifies Safari site-access diagnostics only for page-unavailable on normal or redacted webpages',()=>{
  expect(isSafariSiteAccessDiagnostic('',{code:'page-unavailable'})).toBe(true)
  expect(isSafariSiteAccessDiagnostic('https://example.com/article',{code:'page-unavailable'})).toBe(true)
  expect(isSafariSiteAccessDiagnostic('http://localhost:3000',{code:'page-unavailable'})).toBe(true)
  expect(isSafariSiteAccessDiagnostic('file:///tmp/demo.html',{code:'page-unavailable'})).toBe(false)
  expect(isSafariSiteAccessDiagnostic('safari-extension://abc/options.html',{code:'page-unavailable'})).toBe(false)
  expect(isSafariSiteAccessDiagnostic('https://example.com',{code:'network'})).toBe(false)
  expect(isSafariSiteAccessDiagnostic('https://example.com',undefined)).toBe(false)
})

it('manages toggleHighlight ownership, non-boolean snapshots, guards, and late rejections cleanly',async()=>{
  // Guard checks: inactive, busy, savingRule, config off, site disabled, unsupported
  for(const reason of ['inactive','busy','savingRule','off','disabled','unsupported'] as const){
    const f=setup()
    if(reason==='inactive') f.setActive(false)
    if(reason==='busy') f.state.highlightBusy=true
    if(reason==='savingRule') f.state.savingRule=true
    if(reason==='off') f.cfg.on=false
    if(reason==='disabled') f.cfg.disabledExtensionDomains=['example.com']
    if(reason==='unsupported') f.state.highlightSupported=false
    await f.actions.toggleHighlight()
    expect(f.send).not.toHaveBeenCalled()
  }

  // Non-boolean enabled snapshot object (e.g. {phase: 'unsupported'}) does not mark highlightKnown or enabled
  const f0=setup()
  f0.send.mockResolvedValueOnce({status:'success',isTranslated:false,informationHighlight:{phase:'unsupported'}})
  await f0.actions.hydrate()
  expect(f0.state.highlightSupported).toBe(false)
  expect(f0.state.highlightKnown).toBe(false)

  // Invalidation while awaiting SET_INFORMATION_HIGHLIGHT_ENABLED discards late resolve AND late rejection
  const f1=setup()
  f1.state.highlightKnown=true;f1.state.highlightEnabled=false;f1.state.highlightSupported=true
  const pendingSet=deferred()
  f1.send.mockReturnValueOnce(pendingSet.promise)
  const run1=f1.actions.toggleHighlight();await settle()
  f1.actions.invalidate()
  pendingSet.resolve({success:true,state:{enabled:true,phase:'active'}});await run1
  expect(f1.state.highlightEnabled).toBe(false)

  const pendingReject=deferred()
  f1.send.mockReturnValueOnce(pendingReject.promise)
  const run2=f1.actions.toggleHighlight();await settle()
  f1.actions.invalidate()
  pendingReject.reject(new Error('late failure'));await run2
  expect(f1.notice).not.toHaveBeenCalled()
  expect(f1.state.highlightSupported).toBe(true)

  // Invalidation while awaiting target(current) exits cleanly
  const f2=setup()
  const pendingTab=deferred<any>()
  f2.getTab.mockReturnValueOnce(pendingTab.promise)
  const run3=f2.actions.toggleHighlight();await settle()
  f2.actions.invalidate()
  pendingTab.resolve({id:7,url:'https://example.com/a'});await run3
  expect(f2.send).not.toHaveBeenCalled()
})

describe('本地 file:// 页面始终支持并按浏览器文件权限诊断引导（#1532）', () => {
  it('默认直接支持 file://，按 isAllowedFileSchemeAccess 区分缺权限与需刷新，授权后正常翻译与恢复', async () => {
    const fileUrl = 'file:///Users/dev/target/doc/crate/index.html'

    // 1. 显式端口返回 false（Chrome/Edge 未勾选允许访问文件网址）-> local-file-access-required
    const cfg = new Config(); cfg.on = true
    const state: PopupPageState = {tabId: 7, url: fileUrl, domain: '', translated: false, busy: false, savingRule: false}
    let active = true
    const getTab = vi.fn(async (): Promise<PopupActiveTab> => ({id: 7, url: fileUrl}))
    const send = vi.fn(async () => { throw new Error('Could not establish connection. Receiving end does not exist.') })
    const notice = vi.fn(), failure = vi.fn(), isAllowed = vi.fn(async () => false)
    const actions = createPopupPageActions({
      state, config: () => cfg, active: () => active, warning: () => '', getTab, send,
      persistRule: async () => undefined, notice, close: vi.fn(), translate: key => key,
      onFailure: failure, isAllowedFileSchemeAccess: isAllowed, thunderbird: false,
    })
    await actions.toggle()
    expect(isAllowed).toHaveBeenCalledOnce()
    expect(failure).toHaveBeenLastCalledWith(expect.objectContaining({
      code: 'local-file-access-required',
      actions: ['refresh', 'dismiss'],
    }))
    expect(notice).toHaveBeenLastCalledWith('diagnostics.local-file-access-required.title', 'error')

    // 2. 端口抛错或返回 undefined（不支持该 API）-> 回退 local-file-access-required
    isAllowed.mockRejectedValueOnce(new Error('unsupported'))
    await actions.toggle()
    expect(failure).toHaveBeenLastCalledWith(expect.objectContaining({code: 'local-file-access-required'}))
    isAllowed.mockResolvedValueOnce(undefined as unknown as boolean)
    await actions.toggle()
    expect(failure).toHaveBeenLastCalledWith(expect.objectContaining({code: 'local-file-access-required'}))

    // 3. 端口返回 true -> 权限已开启但页面尚未注入脚本 -> 保留 page-unavailable（提示刷新）
    isAllowed.mockResolvedValueOnce(true)
    await actions.toggle()
    expect(failure).toHaveBeenLastCalledWith(expect.objectContaining({code: 'page-unavailable'}))
    expect(notice).toHaveBeenLastCalledWith('当前页面暂不支持翻译，请刷新后重试', 'error')

    // 4. 异步权限检查期间 Popup 关闭 -> 不产生陈旧通知或诊断
    const pendingAllowed = deferred<boolean>()
    isAllowed.mockReturnValueOnce(pendingAllowed.promise)
    failure.mockClear(); notice.mockClear()
    const inFlight = actions.toggle()
    await settle()
    active = false
    pendingAllowed.resolve(false)
    await inFlight
    expect(failure).not.toHaveBeenCalled()
    expect(notice).not.toHaveBeenCalled()

    // 5. 未注入端口时自动调用全局 browser.extension.isAllowedFileSchemeAccess，缺失 API 时安全回退
    const globalCheck = vi.fn(async () => false)
    vi.stubGlobal('browser', {extension: {isAllowedFileSchemeAccess: globalCheck}})
    const fGlobal = setup(); fGlobal.state.url = fileUrl; fGlobal.state.domain = ''
    fGlobal.getTab.mockResolvedValue({id: 7, url: fileUrl})
    fGlobal.send.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
    await fGlobal.actions.toggle()
    expect(globalCheck).toHaveBeenCalledOnce()
    expect(fGlobal.failure).toHaveBeenLastCalledWith(expect.objectContaining({code: 'local-file-access-required'}))

    vi.stubGlobal('browser', {extension: {}})
    fGlobal.send.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))
    await fGlobal.actions.toggle()
    expect(fGlobal.failure).toHaveBeenLastCalledWith(expect.objectContaining({code: 'local-file-access-required'}))

    // 6. 默认配置下内容脚本就绪时正常全文翻译、恢复与局部翻译
    fGlobal.send.mockResolvedValueOnce({status: 'success', isTranslated: true})
    await fGlobal.actions.toggle()
    expect(fGlobal.state.translated).toBe(true)
    fGlobal.send.mockResolvedValueOnce({status: 'success', isTranslated: false})
    await fGlobal.actions.toggle()
    expect(fGlobal.state.translated).toBe(false)
    fGlobal.send.mockResolvedValueOnce({status: 'success'})
    await fGlobal.actions.section()
    expect(fGlobal.send).toHaveBeenLastCalledWith(7, {type: 'contextMenuTranslate', action: 'section'})
  })
})
