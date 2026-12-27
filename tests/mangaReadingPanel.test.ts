import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import type {MangaReadingCandidate, MangaReadingResult} from '@/src/features/image-translation/content/mangaReadingCoordinator';
import type {MangaReadingLine} from '@/src/features/image-translation/content/mangaReadingSnapshots';
import {translateLegacyText} from '@/src/core/i18n';
import {mangaReadingLegacyMessages} from '@/src/core/i18n/messages/manga';
import {registerAllUiLanguageBundles} from './helpers/uiLanguageBundles';
const vue = createRequire(import.meta.url)('vue') as typeof import('vue');
let component: any, dispose: (() => void) | undefined;
beforeAll(async () => {component = (await import('@/src/features/image-translation/ui/MangaReadingPanel.vue')).default;});
afterEach(() => {dispose?.();dispose = undefined;});
interface Node {tag:string; text:string; props:Record<string,any>;children:Node[];parent:Node|null;isConnected:boolean;scrollTop:number;focus:ReturnType<typeof vi.fn>;getRootNode:()=>{activeElement:Node|null};contains:(value:Node)=>boolean}
let active:Node|null = null;
const node = (tag:string,text=''):Node => {
  const value:Node = {tag,text,props:{},children:[],parent:null,isConnected:true,scrollTop:0,focus:vi.fn(() => {active = value;}),getRootNode:()=>({get activeElement(){return active;}}),contains:(child) => {for(let current:Node|null=child;current;current=current.parent)if(current===value)return true;return false;}};
  return value;
};
function focusedTrigger() {
  const trigger=node('trigger'), document={get activeElement(){return active;},body:node('body'),documentElement:node('html')};
  Object.assign(trigger,{ownerDocument:document,getRootNode:()=>document,matches:()=>false,getClientRects:()=>[{}]});active=trigger;return trigger;
}
function find(root:Node,predicate:(node:Node)=>boolean):Node|undefined {if(predicate(root))return root;for(const child of root.children){const result=find(child,predicate);if(result)return result;}}
function textContent(value:Node):string {return value.text+value.children.map(textContent).join('');}
function deferred<T>() {let resolve!:(value:T)=>void, reject!:(reason:unknown)=>void;const promise = new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
const trusted = {isTrusted:true} as MouseEvent;
const line = (text:string,sourceText?:string):MangaReadingLine => ({text,bbox:{x0:0,y0:0,x1:10,y1:10},...(sourceText===undefined?{}:{sourceText})});
const targets:MangaReadingCandidate[] = [
  {kind:'image',ordinal:1,token:{}}, {kind:'canvas',ordinal:2,token:{}},
  {kind:'background',ordinal:3,token:{}}, {kind:'segment',ordinal:4,token:{},segment:{top:2048,height:1024}},
];
async function mount(theme:'light'|'dark' = 'light') {
  active=null;
  const props = {theme,onOpened:vi.fn(),onClosed:vi.fn(),list:vi.fn(()=>({status:'ready',items:targets} as const)),read:vi.fn(async (_token:object,_signal:AbortSignal):Promise<MangaReadingResult>=>({status:'ready',lines:[line('译文','原文')]})),observe:vi.fn((_token:object,_invalid:()=>void):(()=>void)|undefined=>()=>{}),copy:vi.fn(async (_text:string)=>{}),translate:vi.fn((text:string)=>text)};
  const remove=(value:Node)=>{if(value.parent){const i=value.parent.children.indexOf(value);if(i>=0)value.parent.children.splice(i,1);value.parent=null;}};
  const renderer=vue.createRenderer<Node,Node>({patchProp:(value,key,_old,next)=>{value.props[key]=next;},insert:(value,parent,anchor)=>{remove(value);const index=anchor?parent.children.indexOf(anchor):-1;parent.children.splice(index<0?parent.children.length:index,0,value);value.parent=parent;},remove,createElement:tag=>node(tag),createText:text=>node('#text',text),createComment:text=>node('#comment',text),setText:(value,text)=>{value.text=text;},setElementText:(value,text)=>{value.text=text;value.children=[];},parentNode:value=>value.parent,nextSibling:value=>value.parent?.children[value.parent.children.indexOf(value)+1]??null,querySelector:()=>null,setScopeId:()=>{},insertStaticContent:()=>{throw Error('unexpected static content');}});
  let instance:any, panel:any;const root=node('root');const app=renderer.createApp({setup:()=>()=>vue.h(component,{...props,ref:(value:any)=>{if(value){instance=value;panel=value.$.setupState;}}})});
  app.provide(vue.ssrContextKey,{modules:new Set()});app.mount(root);dispose=()=>app.unmount();await vue.nextTick();
  const get=(predicate:(node:Node)=>boolean)=>find(root,predicate), button=(text:string)=>get(value=>value.tag==='button' && textContent(value)===text);
  const tick=async()=>{await vue.nextTick();await Promise.resolve();await vue.nextTick();};
  return {props,instance,panel,root,get,button,tick};
}

describe('standalone manga reading panel prototype',()=>{
  it('requires an explicit trusted open and exposes distinguishable candidates without reading them',async()=>{
    const h=await mount();expect(h.props.list).not.toHaveBeenCalled();expect(await h.instance.open({isTrusted:false})).toBe(false);expect(h.props.list).not.toHaveBeenCalled();
    await h.instance.open(trusted,focusedTrigger());await h.tick();expect(h.props.onOpened).toHaveBeenCalledOnce();expect(h.props.list).toHaveBeenCalledOnce();expect(h.props.read).not.toHaveBeenCalled();
    for(const text of ['图片 1','画布 2','背景图片 3','长图片段 4 · 像素位置 2048–3072'])expect(h.button(text)).toBeDefined();
    expect(h.get(n=>n.props.role==='dialog')?.props['aria-label']).toBe('漫画文字');expect(active).toBe(h.get(n=>n.props.role==='dialog'));
  });
  it.each(targets)('reads the original token for $kind only after user selection',async item=>{
    const h=await mount();await h.instance.open(trusted);const button=h.get(n=>n.tag==='button' && n.text.startsWith(({image:'图片',canvas:'画布',background:'背景图片',segment:'长图片段'} as const)[item.kind]))!;
    button.props.onClick({isTrusted:false});expect(h.props.read).not.toHaveBeenCalled();button.props.onClick(trusted);await h.tick();
    expect(h.props.read.mock.calls[0][0]).toBe(item.token);expect(h.panel.status).toBe('ready');expect(h.get(n=>n.tag==='pre'&&n.text==='译文')).toBeDefined();
    expect(h.get(n=>n.tag==='nav'&&n.props['aria-label']==='文字部分')).toBeUndefined();
    expect(h.get(n=>n.text==='此片段可能包含相邻片段的文字') !== undefined).toBe(item.kind==='segment');
    expect(h.get(n=>n.text==='画布文字来自最近完成的翻译快照，画面变化可能尚未同步') !== undefined).toBe(item.kind==='canvas');
  });
  it('shows and copies the warning with uncertain alternative numbers',async()=>{
    const h=await mount();h.props.read.mockResolvedValueOnce({status:'ready',lines:[{...line('08:45'),numericUncertain:true},{...line('12:34'),numericUncertain:true}]});
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();
    expect(h.get(n=>n.text==='数字识别可能有误，请对照原图')).toBeDefined();
    h.button('复制全部')!.props.onClick(trusted);await h.tick();
    expect(h.props.copy).toHaveBeenCalledWith('08:45\n数字识别可能有误，请对照原图\n\n12:34\n数字识别可能有误，请对照原图');
  });
  it('identifies translations withheld from the image',async()=>{
    const h=await mount();h.props.read.mockResolvedValueOnce({status:'ready',lines:[{...line('译文'),renderSkipped:true}]});
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();
    expect(h.get(n=>n.text==='为保留原文，此译文未绘制到图片')).toBeDefined();
  });
  it('offers only withheld translations with an effective source-to-translation change',async()=>{
    const h=await mount();const target={...line('再加上一点额外的服务，那就更好了！',"AND IT'DBEEVEN BETTERWITHA LITTLEEXTRA SERVICE!"),renderSkipped:true as const};
    const unchanged=[{...line('没有来源'),renderSkipped:true as const},{...line('相同','相同'),renderSkipped:true as const},{...line('  ','SOURCE'),renderSkipped:true as const},{...line('STI LEI EX TRA','STI L E I EX T R A'),renderSkipped:true as const},{...line('Hello!','hello'),renderSkipped:true as const},line('已绘制译文','DRAWN')];
    h.props.read.mockResolvedValueOnce({status:'ready',lines:[...unchanged,target]});
    await h.instance.open(trusted);expect(h.button('未绘制译文 · 1')).toBeUndefined();h.button('图片 1')!.props.onClick(trusted);await h.tick();
    const filter=h.button('未绘制译文 · 1')!;expect(filter).toBeDefined();expect(filter.props['aria-pressed']).toBe(false);
    filter.props.onClick({isTrusted:false});await h.tick();expect(h.panel.pages.flat()).toHaveLength(7);
    filter.props.onClick(trusted);await h.tick();expect(h.panel.pages.flat().map((value:MangaReadingLine)=>value.text)).toEqual([target.text]);
    expect(h.button('未绘制译文 · 1')!.props['aria-pressed']).toBe(true);expect(h.props.read).toHaveBeenCalledOnce();expect(h.props.observe).toHaveBeenCalledOnce();
  });
  it('filters complete pages in source order and keeps copy-all explicitly canonical without another read',async()=>{
    const h=await mount();const source=Array.from({length:70},(_,index)=>({...line(`译文 ${index}`,`SOURCE ${index}`),...(index%2===0?{renderSkipped:true as const}:{})}));
    source.push({...line('STI LEI EX TRA','STI L E I EX T R A'),renderSkipped:true});const before=JSON.stringify(source);
    source.forEach(value=>{Object.freeze(value.bbox);Object.freeze(value);});Object.freeze(source);
    h.props.read.mockResolvedValueOnce({status:'ready',lines:source});await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();
    expect(h.panel.pages).toHaveLength(3);expect(h.get(n=>n.tag==='nav'&&n.props['aria-label']==='文字部分')).toBeDefined();h.button('下一部分')!.props.onClick(trusted);h.button('下一部分')!.props.onClick(trusted);await h.tick();expect(h.panel.pageIndex).toBe(2);
    h.button('未绘制译文 · 35')!.props.onClick(trusted);await h.tick();expect(h.panel.pageIndex).toBe(0);expect(h.panel.pages).toHaveLength(2);
    const expected=source.filter((_,index)=>index<70&&index%2===0);expect(h.panel.pages.flat().map((value:MangaReadingLine)=>value.text)).toEqual(expected.map(value=>value.text));
    h.button('下一部分')!.props.onClick(trusted);await h.tick();h.button('复制当前部分')!.props.onClick(trusted);await h.tick();expect(h.props.copy.mock.calls[0][0]).toBe(expected.slice(32).map(value=>value.text).join('\n\n'));
    expect(h.button('复制全部')).toBeUndefined();h.button('复制全文')!.props.onClick(trusted);await h.tick();expect(h.props.copy.mock.calls[1][0]).toBe(source.map(value=>value.text).join('\n\n'));
    h.button('未绘制译文 · 35')!.props.onClick(trusted);await h.tick();expect(h.panel.pageIndex).toBe(0);expect(h.panel.pages).toHaveLength(3);expect(h.panel.pages.flat().map((value:MangaReadingLine)=>value.text)).toEqual(source.map(value=>value.text));
    expect(h.button('复制全部')).toBeDefined();expect(h.panel.feedback).toBe('');expect(JSON.stringify(source)).toBe(before);expect(h.props.read).toHaveBeenCalledOnce();expect(h.props.observe).toHaveBeenCalledOnce();
  });
  it('resets owned scroll positions in both filter directions when the first section remains long',async()=>{
    const h=await mount();h.props.read.mockResolvedValueOnce({status:'ready',lines:[line('全文开头'),...Array.from({length:64},(_,index)=>({...line(`译文 ${index}`,`SOURCE ${index}`),renderSkipped:true as const}))]});
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();
    const body=h.get(value=>value.props.class==='fr-manga-reading-body'&&value.props.tabindex==='0')!,panel=h.get(value=>value.props.role==='dialog')!,outside=node('outside');
    outside.scrollTop=940;active=outside;
    for(const filtered of [true,false]){
      body.scrollTop=480;panel.scrollTop=120;h.button('未绘制译文 · 64')!.props.onClick(trusted);await h.tick();
      expect(h.panel.skippedOnly).toBe(filtered);expect(h.panel.pages[0]).toHaveLength(32);expect(h.panel.pages[0][0].text).toBe(filtered?'译文 0':'全文开头');
      expect(h.get(value=>value.props.class==='fr-manga-reading-body'&&value.props.tabindex==='0')).toBe(body);expect(body.scrollTop).toBe(0);expect(panel.scrollTop).toBe(0);
      expect(outside.scrollTop).toBe(940);expect(active).toBe(outside);
    }
    expect(h.props.read).toHaveBeenCalledOnce();expect(h.props.observe).toHaveBeenCalledOnce();
  });
  it('does not apply a queued filter scroll reset after the panel closes',async()=>{
    const h=await mount();h.props.read.mockResolvedValueOnce({status:'ready',lines:[{...line('译文','SOURCE'),renderSkipped:true}]});
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();
    const body=h.get(value=>value.props.class==='fr-manga-reading-body'&&value.props.tabindex==='0')!,panel=h.get(value=>value.props.role==='dialog')!;
    body.scrollTop=480;panel.scrollTop=120;h.button('未绘制译文 · 1')!.props.onClick(trusted);h.instance.close();await h.tick();
    expect(body.scrollTop).toBe(480);expect(panel.scrollTop).toBe(120);expect(h.get(value=>value.props.role==='dialog')).toBeUndefined();
  });
  it.each(['back','close','invalidate','unmount'] as const)('clears the withheld view and pending-copy ownership on %s',async action=>{
    const h=await mount(),pending=deferred<void>(),stop=vi.fn();h.props.observe.mockReturnValueOnce(stop);
    h.props.read.mockResolvedValueOnce({status:'ready',lines:Array.from({length:40},(_,index)=>({...line(`译文 ${index}`,`SOURCE ${index}`),renderSkipped:true}))});
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();h.button('未绘制译文 · 40')!.props.onClick(trusted);await h.tick();h.button('下一部分')!.props.onClick(trusted);await h.tick();
    h.props.copy.mockReturnValueOnce(pending.promise);h.button('复制全文')!.props.onClick(trusted);
    if(action==='back')h.button('选择其他页面')!.props.onClick(trusted);else if(action==='unmount'){dispose?.();dispose=undefined;}else h.instance[action]();
    pending.reject(Error('late old view'));await h.tick();expect(h.panel.skippedOnly).toBe(false);expect(h.panel.pageIndex).toBe(0);expect(h.panel.feedback).toBe('');expect(stop).toHaveBeenCalledOnce();
    expect(h.get(n=>n.tag==='pre'&&n.text==='译文 0')).toBeUndefined();
    if(action==='back'){
      h.button('画布 2')!.props.onClick(trusted);await h.tick();expect(h.panel.skippedOnly).toBe(false);expect(h.panel.pages.flat().map((value:MangaReadingLine)=>value.text)).toEqual(['译文']);expect(h.button('未绘制译文 · 40')).toBeUndefined();expect(h.props.read).toHaveBeenCalledTimes(2);
    }
  });
  it('rejects oversize content completely and paginates complete lines without truncation',async()=>{
    const h=await mount();h.props.read.mockResolvedValueOnce({status:'ready',lines:[line('x'.repeat(16001))]}).mockResolvedValueOnce({status:'ready',lines:Array.from({length:40},(_,i)=>line(`行 ${i}`))});
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();expect(h.panel.status).toBe('overBudget');expect(h.get(n=>n.tag==='pre')).toBeUndefined();
    h.button('选择其他页面')!.props.onClick(trusted);await h.tick();h.button('图片 1')!.props.onClick(trusted);await h.tick();expect(h.panel.pages).toHaveLength(2);expect(h.panel.pages.flat().map((x:MangaReadingLine)=>x.text)).toEqual(Array.from({length:40},(_,i)=>`行 ${i}`));
    h.button('下一部分')!.props.onClick(trusted);await h.tick();h.button('复制当前部分')!.props.onClick(trusted);await h.tick();expect(h.props.copy.mock.calls[0][0]).toBe(Array.from({length:8},(_,i)=>`行 ${i+32}`).join('\n\n'));
    h.button('复制全部')!.props.onClick(trusted);await h.tick();expect(h.props.copy.mock.calls[1][0]).toBe(Array.from({length:40},(_,i)=>`行 ${i}`).join('\n\n'));
  });
  it.each(['empty','pending','error','unavailable','stale','cancelled','overBudget'] as const)('displays %s without starting another read',async status=>{
    const h=await mount();h.props.read.mockResolvedValueOnce({status});await h.instance.open(trusted);h.button('画布 2')!.props.onClick(trusted);await h.tick();expect(h.panel.status).toBe(status);expect(h.props.read).toHaveBeenCalledOnce();expect(h.get(n=>n.props.role==='status')).toBeDefined();
  });
  it.each(['close','invalidate','unmount'] as const)('aborts and ignores late read after %s',async action=>{
    const h=await mount(), pending=deferred<MangaReadingResult>();h.props.read.mockReturnValueOnce(pending.promise);await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);const signal=h.props.read.mock.calls[0][1];
    if(action==='unmount'){dispose?.();dispose=undefined;}else h.instance[action]();expect(signal.aborted).toBe(true);pending.resolve({status:'ready',lines:[line('迟到内容')]});await h.tick();expect(h.get(n=>n.text==='迟到内容')).toBeUndefined();
  });
  it('does not let an older selection overwrite a newer selection',async()=>{
    const h=await mount(), first=deferred<MangaReadingResult>(), second=deferred<MangaReadingResult>();h.props.read.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);const signal=h.props.read.mock.calls[0][1];await h.tick();h.button('选择其他页面')!.props.onClick(trusted);await h.tick();h.button('画布 2')!.props.onClick(trusted);expect(signal.aborted).toBe(true);
    first.resolve({status:'ready',lines:[line('旧')]});second.resolve({status:'ready',lines:[line('新')]});await h.tick();expect(h.get(n=>n.text==='旧')).toBeUndefined();expect(h.get(n=>n.text==='新')).toBeDefined();
  });
  it('compares and copies only from a trusted action, retaining failed-copy feedback and ignoring late results after close',async()=>{
    const h=await mount();await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();expect(h.get(n=>n.props.class==='fr-manga-reading-line-label')).toBeUndefined();h.button('原文对照')!.props.onClick();await h.tick();expect(h.get(n=>n.tag==='pre'&&n.text==='原文')).toBeDefined();expect(h.get(n=>n.tag==='span'&&textContent(n)==='译文')).toBeDefined();
    h.button('复制全部')!.props.onClick({isTrusted:false});expect(h.props.copy).not.toHaveBeenCalled();h.props.copy.mockRejectedValueOnce(Error('denied'));h.button('复制全部')!.props.onClick(trusted);await h.tick();expect(h.props.copy).toHaveBeenCalledWith('原文\n译文');expect(h.panel.feedback).toContain('复制失败');
    const wait=deferred<void>();h.props.copy.mockReturnValueOnce(wait.promise);h.button('复制全部')!.props.onClick(trusted);h.instance.close();wait.resolve();await h.tick();expect(h.panel.feedback).toBe('');
  });
  it('restores focus only to a connected visible trigger while panel owns focus',async()=>{
    const h=await mount(), trigger=focusedTrigger(),focus=trigger.focus;await h.instance.open(trusted,trigger);h.instance.close();expect(h.props.onClosed).toHaveBeenCalledOnce();expect(focus).toHaveBeenCalledOnce();
    active=trigger;await h.instance.open(trusted,trigger);active=node('outside');h.instance.close();expect(focus).toHaveBeenCalledOnce();
    active=trigger;await h.instance.open(trusted,{...trigger,isConnected:false});h.instance.close();expect(focus).toHaveBeenCalledOnce();
  });
  it('does not steal focus if focus moves away while opening',async()=>{
    const h=await mount(),trigger=focusedTrigger(),outside=node('outside');
    const opening=h.instance.open(trusted,trigger);active=outside;await opening;await h.tick();
    expect(active===outside).toBe(true);expect(h.get(n=>n.props.role==='dialog')).toBeDefined();
  });
  it('checks document focus separately when opening from a shadow root',async()=>{
    const h=await mount(),trigger=node('trigger'),outside=node('outside'),host=node('host');active=trigger;
    const document={activeElement:host,body:node('body'),documentElement:node('html')};Object.assign(host,{getRootNode:()=>document});
    const sourceRoot:{host:Node;activeElement:Node|null}={host,activeElement:trigger};Object.assign(trigger,{ownerDocument:document,getRootNode:()=>sourceRoot});
    const opening=h.instance.open(trusted,trigger);document.activeElement=outside;sourceRoot.activeElement=null;active=outside;await opening;await h.tick();
    expect(active===outside).toBe(true);expect(h.get(n=>n.props.role==='dialog')).toBeDefined();
  });
  it.each(['iframe','closed shadow host','other control'])('does not focus the panel when %s already owns focus',async kind=>{
    const h=await mount(),trigger=node('trigger'),outside=node(kind),host=node('trigger-host'),body=node('body');active=outside;
    const document={activeElement:outside,body,documentElement:node('html')};
    Object.assign(trigger,{ownerDocument:document,getRootNode:()=>({activeElement:null,host})});
    await h.instance.open(trusted,trigger);await h.tick();expect(active===outside).toBe(true);expect(h.get(n=>n.props.role==='dialog')).toBeDefined();
  });
  it('does not assume focus ownership when the entry trigger is unavailable',async()=>{
    const h=await mount(),outside=node('outside');active=outside;await h.instance.open(trusted);await h.tick();
    expect(active===outside).toBe(true);expect(h.get(n=>n.props.role==='dialog')).toBeDefined();
  });
  it.each([1,2])('focuses the panel from the entry through %s closed shadow roots',async depth=>{
    const h=await mount(),trigger=node('trigger'),body=node('body'),outerHost=node('outer-host');active=trigger;
    const document={activeElement:outerHost,body,documentElement:node('html')};Object.assign(outerHost,{getRootNode:()=>document});
    let host=outerHost;
    if(depth===2){const innerHost=node('inner-host'),outerRoot={host:outerHost,activeElement:innerHost};Object.assign(innerHost,{getRootNode:()=>outerRoot});host=innerHost;}
    const sourceRoot={host,activeElement:trigger};Object.assign(trigger,{ownerDocument:document,getRootNode:()=>sourceRoot});
    await h.instance.open(trusted,trigger);await h.tick();expect(active===h.get(n=>n.props.role==='dialog')).toBe(true);
  });
  it('focuses the panel when the document has no focused control',async()=>{
    const h=await mount(),trigger=node('trigger'),body=node('body'),host=node('host');active=body;
    Object.assign(body,{matches:()=>false});
    const document={activeElement:body,body,documentElement:node('html')};Object.assign(host,{getRootNode:()=>document});
    const sourceRoot={host,activeElement:null};Object.assign(trigger,{ownerDocument:document,getRootNode:()=>sourceRoot});
    await h.instance.open(trusted,trigger);await h.tick();expect(active===h.get(n=>n.props.role==='dialog')).toBe(true);
  });
  it('preserves external document focus that changes while the entry root remains unfocused',async()=>{
    const h=await mount(),trigger=node('trigger'),body=node('body'),outside=node('outside'),host=node('host');active=body;
    Object.assign(body,{matches:()=>false});const document={activeElement:body,body,documentElement:node('html')};
    Object.assign(host,{getRootNode:()=>document});const sourceRoot={host,activeElement:null};Object.assign(trigger,{ownerDocument:document,getRootNode:()=>sourceRoot});
    const opening=h.instance.open(trusted,trigger);document.activeElement=outside;active=outside;await opening;await h.tick();
    expect(sourceRoot.activeElement).toBeNull();expect(active===outside).toBe(true);
  });
  it('does not treat a focused shadow descendant of body as an unfocused document',async()=>{
    const h=await mount(),trigger=node('trigger'),body=node('body'),host=node('host');active=body;
    Object.assign(body,{matches:(selector:string)=>selector===':focus-within'});
    const document={activeElement:body,body,documentElement:node('html')};Object.assign(host,{getRootNode:()=>document});
    const sourceRoot={host,activeElement:null};Object.assign(trigger,{ownerDocument:document,getRootNode:()=>sourceRoot});
    await h.instance.open(trusted,trigger);await h.tick();expect(active===body).toBe(true);
  });
  it('does not focus the panel if the entry disconnects while opening',async()=>{
    const h=await mount(),trigger=node('trigger'),body=node('body'),host=node('host');active=body;
    Object.assign(body,{matches:()=>false});const document={activeElement:body,body,documentElement:node('html')};
    Object.assign(host,{getRootNode:()=>document});const sourceRoot={host,activeElement:null};Object.assign(trigger,{ownerDocument:document,getRootNode:()=>sourceRoot});
    const opening=h.instance.open(trusted,trigger);trigger.isConnected=false;await opening;await h.tick();expect(active===body).toBe(true);
  });
  it.each([1,2])('preserves focus changes %s open shadow roots deep while opening',async depth=>{
    const h=await mount(),trigger=node('trigger'),host=node('host'),foreignHost=node('foreign-host'),first=node('first'),second=node('second');active=trigger;
    const document={activeElement:host,body:node('body'),documentElement:node('html')};Object.assign(host,{getRootNode:()=>document});
    const sourceRoot={host,activeElement:trigger};Object.assign(host,{shadowRoot:sourceRoot});Object.assign(trigger,{ownerDocument:document,getRootNode:()=>sourceRoot});
    const leafRoot={activeElement:first};let shadowRoot:object=leafRoot;
    if(depth===2){const nestedHost=node('nested');Object.assign(nestedHost,{shadowRoot:leafRoot});shadowRoot={activeElement:nestedHost};}
    Object.assign(foreignHost,{shadowRoot});
    const opening=h.instance.open(trusted,trigger);sourceRoot.activeElement=foreignHost;leafRoot.activeElement=second;active=second;await opening;await h.tick();
    expect(active===second).toBe(true);expect(h.get(n=>n.props.role==='dialog')).toBeDefined();
  });
  it('localizes labels and empty state without triggering a read',async()=>{
    const h=await mount();h.props.translate.mockImplementation(text=>({'漫画文字':'Manga text','图片':'Image','当前没有可查看的页面':'No visible pages'} as Record<string,string>)[text]??text);
    await h.instance.open(trusted);await h.tick();expect(h.get(n=>n.props.role==='dialog')?.props['aria-label']).toBe('Manga text');expect(h.button('Image 1')).toBeDefined();
    h.props.list.mockReturnValueOnce({status:'ready',items:[]});h.panel.refresh();await h.tick();expect(h.get(n=>n.text==='No visible pages')).toBeDefined();expect(h.props.read).not.toHaveBeenCalled();
  });
  it('handles keyboard Escape and restores the invoking control',async()=>{
    const h=await mount(), trigger=focusedTrigger(),focus=trigger.focus;
    await h.instance.open(trusted,trigger);const stopPropagation=vi.fn(),preventDefault=vi.fn();
    h.get(n=>n.props.role==='dialog')!.props.onKeydown({key:'ArrowDown',isTrusted:true,stopPropagation,preventDefault});
    expect(stopPropagation).toHaveBeenCalledOnce();expect(preventDefault).not.toHaveBeenCalled();stopPropagation.mockClear();
    h.get(n=>n.props.role==='dialog')!.props.onKeydown({key:'Escape',isTrusted:true,stopPropagation,preventDefault});await h.tick();
    expect(stopPropagation).toHaveBeenCalledOnce();expect(preventDefault).toHaveBeenCalledOnce();expect(focus).toHaveBeenCalledOnce();expect(h.get(n=>n.props.role==='dialog')).toBeUndefined();
  });
  it('isolates bubbling touch gestures without cancelling native scrolling',async()=>{
    const h=await mount();await h.instance.open(trusted);await h.tick();const dialog=h.get(n=>n.props.role==='dialog')!;
    for(const name of ['onTouchstartPassive','onTouchmovePassive','onTouchendPassive','onTouchcancelPassive']) {
      const stopPropagation=vi.fn(),preventDefault=vi.fn();expect(dialog.props[name]).toBeTypeOf('function');
      dialog.props[name]({stopPropagation,preventDefault});expect(stopPropagation).toHaveBeenCalledOnce();expect(preventDefault).not.toHaveBeenCalled();
    }
  });
  it('moves keyboard focus from the selected candidate to the result and back to the list',async()=>{
    const h=await mount();await h.instance.open(trusted);await h.tick();const candidate=h.button('图片 1')!;active=candidate;
    candidate.props.onClick({isTrusted:true,currentTarget:candidate});await h.tick();const back=h.button('选择其他页面')!;expect(active).toBe(back);
    back.props.onClick({isTrusted:true,currentTarget:back});await h.tick();expect(active).toBe(h.button('图片 1'));
  });
  it('does not steal focus when a selection is closed, invalidated or focus moves before the next tick',async()=>{
    for(const action of ['close','invalidate','outside'] as const) {
      const h=await mount();await h.instance.open(trusted);await h.tick();const candidate=h.button('图片 1')!;active=candidate;
      candidate.props.onClick({isTrusted:true,currentTarget:candidate});const outside=node('outside');
      if(action==='outside')active=outside;else h.instance[action]();await h.tick();expect(active).not.toBe(h.button('选择其他页面'));if(action==='outside')expect(active).toBe(outside);
      dispose?.();dispose=undefined;
    }
  });
  it('uses a layer above the image translation root without assuming the shadow host creates a stacking context',()=>{
    const panel=readFileSync(resolve('src/features/image-translation/ui/manga-entry.css'),'utf8');
    const overlay=readFileSync(resolve('src/features/image-translation/content/runtime.ts'),'utf8');
    const panelLayer=Number(panel.match(/\.fr-manga-reading \{[^}]*z-index:\s*(\d+)/)?.[1]);
    const imageLayer=Number(overlay.match(/z-index: (\d+) !important/)?.[1]);
    expect(panelLayer).toBeGreaterThan(imageLayer);
  });
  it('uses readable snapshot guidance colors in explicit and system dark themes',()=>{
    const panel=readFileSync(resolve('src/features/image-translation/ui/manga-entry.css'),'utf8');
    expect(panel).toMatch(/\.fr-manga-reading\[data-theme="dark"\] \{[^}]*--fr-manga-muted: #a5aebf/);
    expect(panel).toMatch(/@media \(prefers-color-scheme: dark\)[\s\S]*\.fr-manga-reading\[data-theme="auto"\] \{[^}]*--fr-manga-muted: #a5aebf/);
  });
  it('keeps source text and guidance readable against each panel background',()=>{
    const panel=readFileSync(resolve('src/features/image-translation/ui/manga-entry.css'),'utf8');
    const luminance=(hex:string)=>{const rgb=hex.match(/[\da-f]{2}/gi)!.map(v=>parseInt(v,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);return .2126*rgb[0]+.7152*rgb[1]+.0722*rgb[2];};
    const contrast=(a:string,b:string)=>{const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);};
    const light=panel.match(/\.fr-manga-reading,\s*\.fr-manga-entry,[\s\S]*?\{([^}]+)\}/)![1],dark=panel.match(/\.fr-manga-reading\[data-theme="dark"\] \{([^}]+)\}/)![1];
    const color=(block:string,token:string)=>block.match(new RegExp(`--fr-manga-${token}:\\s*(?:var\\([^,]+,\\s*)?#([\\da-f]{6})`,'i'))![1];
    for(const block of [light,dark]){
      expect(contrast(color(block,'muted'),color(block,'surface'))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(color(block,'ink'),color(block,'surface'))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(color(block,'on-brand'),color(block,'brand'))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(color(block,'brand-ink'),color(block,'brand-soft'))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(color(block,'warning'),color(block,'warning-soft'))).toBeGreaterThanOrEqual(4.5);
    }
  });
  it('reports a list budget failure without listing or reading a partial selection',async()=>{
    const h=await mount();h.props.list.mockReturnValueOnce({status:'overBudget'} as any);await h.instance.open(trusted);await h.tick();
    expect(h.panel.status).toBe('overBudget');expect(h.button('图片 1')).toBeUndefined();expect(h.props.read).not.toHaveBeenCalled();
  });
  it.each(['overBudget','error'] as const)('allows a manual recheck after list %s without reading',async failure=>{
    const h=await mount();
    if(failure==='error') h.props.list.mockImplementationOnce(()=>{throw Error('temporary error');});
    else h.props.list.mockReturnValueOnce({status:'overBudget'} as any);
    await h.instance.open(trusted);await h.tick();expect(h.panel.status).toBe(failure);expect(h.props.read).not.toHaveBeenCalled();
    const retry=h.button('重新查看可见页面')!;expect(retry).toBeDefined();active=retry;retry.props.onClick({isTrusted:true,currentTarget:retry});await h.tick();
    expect(h.button('图片 1')).toBeDefined();expect(active).toBe(h.button('图片 1'));expect(h.props.list).toHaveBeenCalledTimes(2);expect(h.props.read).not.toHaveBeenCalled();
  });
  it('allows an explicit recheck after an empty list without starting a read',async()=>{
    const h=await mount();h.props.list.mockReturnValueOnce({status:'ready',items:[]});await h.instance.open(trusted);await h.tick();
    expect(h.panel.status).toBe('noCandidates');expect(h.props.list).toHaveBeenCalledOnce();h.button('重新查看可见页面')!.props.onClick(trusted);await h.tick();
    expect(h.button('图片 1')).toBeDefined();expect(h.props.list).toHaveBeenCalledTimes(2);expect(h.props.read).not.toHaveBeenCalled();
  });
  it('moves focus to a newly available candidate after a recheck, and retains the recheck button when still empty',async()=>{
    const h=await mount();h.props.list.mockReturnValueOnce({status:'ready',items:[]}).mockReturnValueOnce({status:'ready',items:[]});
    await h.instance.open(trusted);await h.tick();let retry=h.button('重新查看可见页面')!;active=retry;
    retry.props.onClick({isTrusted:true,currentTarget:retry});await h.tick();expect(active).toBe(h.button('重新查看可见页面'));
    retry=h.button('重新查看可见页面')!;active=retry;retry.props.onClick({isTrusted:true,currentTarget:retry});await h.tick();
    expect(active).toBe(h.button('图片 1'));expect(h.props.read).not.toHaveBeenCalled();
  });
  it.each(['outside','close'] as const)('does not steal focus from a recheck after %s',async action=>{
    const h=await mount();h.props.list.mockReturnValueOnce({status:'ready',items:[]});await h.instance.open(trusted);await h.tick();
    const retry=h.button('重新查看可见页面')!,outside=node('outside');active=retry;retry.props.onClick({isTrusted:true,currentTarget:retry});
    if(action==='outside')active=outside;else h.instance.close();await h.tick();expect(active).not.toBe(h.button('图片 1'));if(action==='outside')expect(active).toBe(outside);
  });
  it('moves focus to the remaining enabled page button at both boundaries',async()=>{
    const h=await mount();h.props.read.mockResolvedValueOnce({status:'ready',lines:Array.from({length:40},(_,i)=>line(`行 ${i}`))});
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();let next=h.button('下一部分')!;active=next;
    next.props.onClick({isTrusted:true,currentTarget:next});await h.tick();let previous=h.button('上一部分')!;expect(active).toBe(previous);
    previous.props.onClick({isTrusted:true,currentTarget:previous});await h.tick();next=h.button('下一部分')!;expect(active).toBe(next);
  });
  it.each(['outside','close','newer'] as const)('does not steal focus after paging when %s wins',async action=>{
    const h=await mount();h.props.read.mockResolvedValueOnce({status:'ready',lines:Array.from({length:40},(_,i)=>line(`行 ${i}`))});
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();const next=h.button('下一部分')!,outside=node('outside');active=next;
    next.props.onClick({isTrusted:true,currentTarget:next});if(action==='outside')active=outside;else if(action==='close')h.instance.close();else h.panel.compare=true;
    await h.tick();expect(active).not.toBe(h.button('上一部分'));if(action==='outside')expect(active).toBe(outside);
  });
  it('rejects more than the total line budget instead of rendering a truncated result',async()=>{
    const h=await mount();h.props.read.mockResolvedValueOnce({status:'ready',lines:Array.from({length:513},()=>line('a'))});
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();expect(h.panel.status).toBe('overBudget');expect(h.get(n=>n.tag==='pre')).toBeUndefined();
  });
  it('releases observation and exposes no partial text when a result exceeds the character budget',async()=>{
    const h=await mount(),stop=vi.fn();h.props.observe.mockReturnValueOnce(stop);
    h.props.read.mockResolvedValueOnce({status:'ready',lines:[line('x'.repeat(50000))]});
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();
    expect(h.panel.status).toBe('overBudget');expect(stop).toHaveBeenCalledOnce();expect(h.get(n=>n.tag==='pre')).toBeUndefined();expect(h.props.copy).not.toHaveBeenCalled();
  });
  it('shows a read failure but ignores a late failure after the panel closes',async()=>{
    const h=await mount(),pending=deferred<MangaReadingResult>();h.props.read.mockRejectedValueOnce(Error('failed')).mockReturnValueOnce(pending.promise);
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();expect(h.panel.status).toBe('error');
    h.button('选择其他页面')!.props.onClick(trusted);await h.tick();h.button('图片 1')!.props.onClick(trusted);h.instance.close();pending.reject(Error('late'));await h.tick();
    expect(h.get(n=>n.props.role==='dialog')).toBeUndefined();expect(h.props.observe).not.toHaveBeenCalled();
  });
  it('does not let the completion of an earlier copy overwrite a later copy',async()=>{
    const h=await mount(), first=deferred<void>(),second=deferred<void>();h.props.copy.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();h.button('复制全部')!.props.onClick(trusted);h.button('复制当前部分')!.props.onClick(trusted);
    second.resolve();await h.tick();expect(h.panel.feedback).toBe('已复制');first.reject(Error('late failure'));await h.tick();expect(h.panel.feedback).toBe('已复制');
  });
  it('publishes a result only after observation and closes on invalidation',async()=>{
    const h=await mount(), stop=vi.fn();let invalid!:()=>void;h.props.observe.mockImplementation((_token,callback)=>{invalid=callback;return stop;});
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();expect(h.props.observe.mock.calls[0][0]).toBe(targets[0].token);
    expect(h.get(n=>n.text==='译文')).toBeDefined();invalid();await h.tick();expect(stop).toHaveBeenCalledOnce();expect(h.get(n=>n.props.role==='dialog')).toBeUndefined();expect(h.props.onClosed).toHaveBeenCalledOnce();
  });
  it('discards content when observation is unavailable or invalidates synchronously',async()=>{
    const h=await mount();h.props.observe.mockReturnValueOnce(undefined);await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();expect(h.panel.status).toBe('stale');expect(h.get(n=>n.text==='译文')).toBeUndefined();
    h.button('选择其他页面')!.props.onClick(trusted);await h.tick();const stop=vi.fn();h.props.observe.mockImplementationOnce((_token,invalid)=>{invalid();return stop;});h.button('图片 1')!.props.onClick(trusted);await h.tick();
    expect(stop).toHaveBeenCalledOnce();expect(h.get(n=>n.text==='译文')).toBeUndefined();expect(h.get(n=>n.props.role==='dialog')).toBeUndefined();
  });
  it('releases the observed target on replacement, closing and unmount',async()=>{
    const h=await mount(), first=vi.fn(),second=vi.fn(),third=vi.fn();h.props.observe.mockReturnValueOnce(first).mockReturnValueOnce(second).mockReturnValueOnce(third);
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();h.button('选择其他页面')!.props.onClick(trusted);await h.tick();expect(first).toHaveBeenCalledOnce();
    h.button('画布 2')!.props.onClick(trusted);await h.tick();h.instance.close();expect(second).toHaveBeenCalledOnce();
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();dispose?.();dispose=undefined;expect(third).toHaveBeenCalledOnce();
  });
  it.each(['compare','page','filter'] as const)('clears and invalidates copy feedback when %s changes while copying',async mode=>{
    const h=await mount(), pending=deferred<void>();h.props.read.mockResolvedValueOnce({status:'ready',lines:Array.from({length:40},(_,i)=>({...line(`译 ${i}`,`原 ${i}`),renderSkipped:true}))});h.props.copy.mockReturnValueOnce(pending.promise);
    await h.instance.open(trusted);h.button('图片 1')!.props.onClick(trusted);await h.tick();h.button('复制全部')!.props.onClick(trusted);
    h.button(mode==='compare'?'原文对照':mode==='page'?'下一部分':'未绘制译文 · 40')!.props.onClick(trusted);pending.resolve();await h.tick();expect(h.panel.feedback).toBe('');
  });
  it.each(['light','dark'] as const)('uses the injected resolved %s theme',async theme=>{
    const h=await mount(theme);await h.instance.open(trusted);await h.tick();expect(h.get(n=>n.props.role==='dialog')?.props['data-theme']).toBe(theme);
  });
  it('provides real runtime translations for every panel phrase in all six non-Chinese languages',()=>{
    registerAllUiLanguageBundles();const keys=Object.keys(mangaReadingLegacyMessages['en-US']);expect(keys.length).toBeGreaterThan(20);
    for (const language of ['en-US','ja-JP','ko-KR','fr-FR','ru-RU','es-ES'] as const) {
      expect(Object.keys(mangaReadingLegacyMessages[language]).sort()).toEqual([...keys].sort());
      for(const source of [...keys,'等待中','正在准备…','已完成','失败']) {const translated=translateLegacyText(source,language);expect(translated.trim(),`${language}: ${source}`).not.toBe('');expect(translated,`${language}: ${source}`).not.toBe(source);}
    }
  });
  it.each(['en-US','ja-JP','ko-KR','fr-FR','ru-RU','es-ES'] as const)('renders the real %s dialog and candidate labels',async language=>{
    registerAllUiLanguageBundles();const h=await mount();h.props.translate.mockImplementation(text=>translateLegacyText(text,language));
    await h.instance.open(trusted);await h.tick();expect(h.get(n=>n.props.role==='dialog')?.props['aria-label']).toBe(translateLegacyText('漫画文字',language));
    expect(h.button(`${translateLegacyText('图片',language)} 1`)).toBeDefined();expect(h.props.read).not.toHaveBeenCalled();
    h.props.read.mockResolvedValueOnce({status:'ready',lines:[{...line('译文','SOURCE'),renderSkipped:true}]});h.button(`${translateLegacyText('图片',language)} 1`)!.props.onClick(trusted);await h.tick();
    const filter=h.button(`${translateLegacyText('未绘制译文',language)} · 1`)!;expect(filter).toBeDefined();filter.props.onClick(trusted);await h.tick();
    expect(h.button(`${translateLegacyText('未绘制译文',language)} · 1`)!.props.title).toBe(translateLegacyText('查看全文',language));expect(h.button(translateLegacyText('复制全文',language))).toBeDefined();
  });

  it('auto-selects a single candidate on open while allowing explicit return to list', async () => {
    const h = await mount();
    const only: MangaReadingCandidate = {kind: 'image', ordinal: 1, token: {}};
    h.props.list.mockReturnValue({status: 'ready', items: [only]});
    await h.instance.open(trusted); await h.tick();
    expect(h.props.read).toHaveBeenCalledOnce();
    expect(h.props.read.mock.calls[0][0]).toBe(only.token);
    expect(h.get(n => n.tag === 'pre' && n.text === '译文')).toBeDefined();
    expect(h.get(n => n.props.class === 'fr-manga-reading-count')?.text).toBe('1');
    // Returning to list shows the single item without re-auto-selecting
    h.button('选择其他页面')!.props.onClick(trusted); await h.tick();
    expect(h.button('图片 1')).toBeDefined();
    expect(h.props.read).toHaveBeenCalledOnce();
  });

  it('supports per-line copy with 2.5s auto-reset and footer copied feedback auto-reset', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
      const h = await mount();
      h.props.read.mockResolvedValueOnce({status: 'ready', lines: [line('第一句', 'First'), line('第二句', 'Second')]});
      await h.instance.open(trusted); h.button('图片 1')!.props.onClick(trusted); await h.tick();
      const copyBtn = h.get(n => n.props.class === 'fr-manga-reading-item-copy')!;
      copyBtn.props.onClick({isTrusted: false}); expect(h.props.copy).not.toHaveBeenCalled();
      copyBtn.props.onClick(trusted); await h.tick();
      expect(h.props.copy).toHaveBeenCalledWith('第一句');
      expect(copyBtn.props['data-copied']).toBe('true');
      vi.advanceTimersByTime(2500); await h.tick();
      expect(copyBtn.props['data-copied']).toBeUndefined();

      // Compare mode copies source + translation and footer copied auto-resets after 2.5s
      h.button('原文对照')!.props.onClick(); await h.tick();
      h.button('复制全部')!.props.onClick(trusted); await h.tick();
      expect(h.panel.feedback).toBe('已复制');
      expect(h.panel.feedbackState).toBe('copied');
      vi.advanceTimersByTime(2500); await h.tick();
      expect(h.panel.feedback).toBe('');
      expect(h.panel.feedbackState).toBeUndefined();

      // Per-line copy failure sets error feedback
      h.props.copy.mockRejectedValueOnce(new Error('denied'));
      copyBtn.props.onClick(trusted); await h.tick();
      expect(h.panel.feedbackState).toBe('error');
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports prev/next candidate navigation, ArrowLeft/ArrowRight keys, and preserves compare mode', async () => {
    const h = await mount();
    h.props.read
      .mockResolvedValueOnce({status: 'ready', lines: [line('第一页译文', 'Page 1')]})
      .mockResolvedValueOnce({status: 'ready', lines: [line('第二页译文', 'Page 2')]})
      .mockResolvedValueOnce({status: 'ready', lines: [line('第一页译文', 'Page 1')]})
      .mockResolvedValueOnce({status: 'ready', lines: [line('第二页译文', 'Page 2')]})
      .mockResolvedValueOnce({status: 'ready', lines: [line('第一页译文', 'Page 1')]});
    await h.instance.open(trusted); h.button('图片 1')!.props.onClick(trusted); await h.tick();
    h.button('原文对照')!.props.onClick(); await h.tick();
    expect(h.panel.compare).toBe(true);

    const prevBtn = h.get(n => n.tag === 'button' && n.props['aria-label'] === '上一页')!;
    const nextBtn = h.get(n => n.tag === 'button' && n.props['aria-label'] === '下一页')!;
    expect(prevBtn.props.disabled).toBe(true);
    expect(nextBtn.props.disabled).toBe(false);

    // Click next candidate -> preserves compare mode
    nextBtn.props.onClick(trusted); await h.tick();
    expect(h.props.read).toHaveBeenCalledTimes(2);
    expect(h.props.read.mock.calls[1][0]).toBe(targets[1].token);
    expect(h.panel.compare).toBe(true);
    expect(h.get(n => n.tag === 'pre' && n.text === 'Page 2')).toBeDefined();

    // Click prev candidate button works too
    prevBtn.props.onClick(trusted); await h.tick();
    expect(h.props.read).toHaveBeenCalledTimes(3);
    expect(h.props.read.mock.calls[2][0]).toBe(targets[0].token);

    // ArrowRight outside input navigates to next candidate
    const dialog = h.get(n => n.props.role === 'dialog')!;
    const preventRight = vi.fn();
    dialog.props.onKeydown({key: 'ArrowRight', isTrusted: true, target: {tagName: 'SECTION'}, stopPropagation: vi.fn(), preventDefault: preventRight});
    await h.tick();
    expect(preventRight).toHaveBeenCalledOnce();
    expect(h.props.read).toHaveBeenCalledTimes(4);
    expect(h.props.read.mock.calls[3][0]).toBe(targets[1].token);

    // ArrowLeft inside input is ignored
    const preventInput = vi.fn();
    dialog.props.onKeydown({key: 'ArrowLeft', isTrusted: true, target: {tagName: 'INPUT'}, stopPropagation: vi.fn(), preventDefault: preventInput});
    expect(preventInput).not.toHaveBeenCalled();
    expect(h.props.read).toHaveBeenCalledTimes(4);

    // ArrowLeft outside input navigates to previous candidate
    const preventNav = vi.fn();
    dialog.props.onKeydown({key: 'ArrowLeft', isTrusted: true, target: {tagName: 'SECTION'}, stopPropagation: vi.fn(), preventDefault: preventNav});
    await h.tick();
    expect(preventNav).toHaveBeenCalledOnce();
    expect(h.props.read).toHaveBeenCalledTimes(5);
    expect(h.props.read.mock.calls[4][0]).toBe(targets[0].token);
    expect(h.panel.compare).toBe(true);

    // Full close resets compare
    h.instance.close(); await h.tick();
    expect(h.panel.compare).toBe(false);
  });

  it('filters lines with in-panel search and allows inline refresh on pending/stale/error', async () => {
    const h = await mount();
    h.props.read
      .mockResolvedValueOnce({status: 'pending'})
      .mockResolvedValueOnce({status: 'ready', lines: [line('英雄登场', 'Hero arrives'), line('反派逃跑', 'Villain flees'), line('终章预告', 'Final preview')]});
    await h.instance.open(trusted); h.button('图片 1')!.props.onClick(trusted); await h.tick();
    expect(h.panel.status).toBe('pending');
    const retryBtn = h.button('刷新结果')!;
    expect(retryBtn).toBeDefined();
    retryBtn.props.onClick({isTrusted: false}); expect(h.props.read).toHaveBeenCalledOnce();
    retryBtn.props.onClick(trusted); await h.tick();
    expect(h.props.read).toHaveBeenCalledTimes(2);
    expect(h.panel.status).toBe('ready');
    expect(h.get(n => n.props.class === 'fr-manga-reading-count')?.text).toBe('3');

    // Search by English source text (case-insensitive) via actual input handler
    const searchInput = h.get(n => n.tag === 'input' && n.props.class === 'fr-manga-reading-search-input')!;
    searchInput.props.onInput({target: {value: 'HERO'}}); await h.tick();
    expect(h.panel.visibleLines).toHaveLength(1);
    expect(h.get(n => n.props.class === 'fr-manga-reading-count')?.text).toBe('1/3');
    expect(h.get(n => n.props.class === 'fr-manga-reading-search-count')?.text).toBe('1 / 3');
    expect(h.button('复制全文')).toBeDefined();
    expect(h.button('复制全部')).toBeUndefined();

    // IME composing Escape and Escape inside non-empty search input do not close panel
    const dialog = h.get(n => n.props.role === 'dialog')!;
    dialog.props.onKeydown({key: 'Escape', isTrusted: true, isComposing: true, target: {tagName: 'INPUT'}, stopPropagation: vi.fn(), preventDefault: vi.fn()});
    expect(h.panel.searchQuery).toBe('HERO');
    expect(h.get(n => n.props.role === 'dialog')).toBeDefined();
    const preventEsc = vi.fn();
    dialog.props.onKeydown({key: 'Escape', isTrusted: true, target: {tagName: 'INPUT'}, stopPropagation: vi.fn(), preventDefault: preventEsc});
    await h.tick();
    expect(preventEsc).toHaveBeenCalledOnce();
    expect(h.panel.searchQuery).toBe('');
    expect(h.get(n => n.props.role === 'dialog')).toBeDefined();
    expect(h.button('复制全部')).toBeDefined();

    // Search with no match shows empty message
    h.panel.searchQuery = 'nonexistent'; await h.tick();
    expect(h.get(n => n.text === '没有匹配的文字')).toBeDefined();

    // Clear search button restores all lines and refocuses search input
    h.get(n => n.props.class === 'fr-manga-reading-search-clear')!.props.onClick(); await h.tick();
    expect(h.panel.searchQuery).toBe('');
    expect(searchInput.focus).toHaveBeenCalledWith({preventScroll: true});
    expect(h.get(n => n.props.class === 'fr-manga-reading-count')?.text).toBe('3');
  });

  it('retains step focus except at boundaries, ignores modified arrow keys, and prevents stale copy timer from clearing line copy error', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
      const h = await mount();
      await h.instance.open(trusted); h.button('图片 1')!.props.onClick(trusted); await h.tick();
      const prevBtn = h.get(n => n.tag === 'button' && n.props['aria-label'] === '上一页')!;
      const nextBtn = h.get(n => n.tag === 'button' && n.props['aria-label'] === '下一页')!;
      const dialog = h.get(n => n.props.role === 'dialog')!;

      // Clicking next in middle keeps focus on nextBtn rather than stealing to backButton
      active = nextBtn;
      nextBtn.props.onClick({isTrusted: true, currentTarget: nextBtn}); await h.tick();
      expect(active).toBe(nextBtn);

      // Modified arrow keys are ignored
      for (const mod of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey'] as const) {
        const prevCount = h.props.read.mock.calls.length;
        dialog.props.onKeydown({key: 'ArrowRight', isTrusted: true, [mod]: true, target: {tagName: 'SECTION'}, stopPropagation: vi.fn(), preventDefault: vi.fn()});
        expect(h.props.read).toHaveBeenCalledTimes(prevCount);
      }

      // Keyboard ArrowRight does not steal focus
      active = dialog;
      dialog.props.onKeydown({key: 'ArrowRight', isTrusted: true, currentTarget: dialog, target: {tagName: 'SECTION'}, stopPropagation: vi.fn(), preventDefault: vi.fn()});
      await h.tick();
      expect(active).toBe(dialog);

      // Reaching last candidate via nextBtn transfers focus to prevBtn
      active = nextBtn;
      nextBtn.props.onClick({isTrusted: true, currentTarget: nextBtn}); await h.tick();
      expect(nextBtn.props.disabled).toBe(true);
      expect(active).toBe(prevBtn);

      // Stepping back to index 0 transfers focus to nextBtn at boundary
      prevBtn.props.onClick({isTrusted: true, currentTarget: prevBtn}); await h.tick();
      prevBtn.props.onClick({isTrusted: true, currentTarget: prevBtn}); await h.tick();
      active = prevBtn;
      prevBtn.props.onClick({isTrusted: true, currentTarget: prevBtn}); await h.tick();
      expect(prevBtn.props.disabled).toBe(true);
      expect(active).toBe(nextBtn);

      // Stale footer copy timer does not wipe a subsequent per-line copy error
      h.button('复制全部')!.props.onClick(trusted); await h.tick();
      expect(h.panel.feedbackState).toBe('copied');
      h.props.copy.mockRejectedValueOnce(new Error('denied'));
      h.get(n => n.props.class === 'fr-manga-reading-item-copy')!.props.onClick(trusted); await h.tick();
      expect(h.panel.feedbackState).toBe('error');
      vi.advanceTimersByTime(3000); await h.tick();
      expect(h.panel.feedbackState).toBe('error');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshPending reloads only an opened selected pending candidate without stealing focus', async () => {
    const h = await mount();
    // Closed panel -> no-op
    h.instance.refreshPending();
    expect(h.props.read).not.toHaveBeenCalled();

    // Opened with no selection -> no-op
    await h.instance.open(trusted); await h.tick();
    h.instance.refreshPending();
    expect(h.props.read).not.toHaveBeenCalled();

    // Selected pending candidate -> reloads cleanly without moving active focus
    h.props.read
      .mockResolvedValueOnce({status: 'pending'})
      .mockResolvedValueOnce({status: 'ready', lines: [line('刷新后译文', 'Refreshed')]});
    h.button('图片 1')!.props.onClick(trusted); await h.tick();
    expect(h.panel.status).toBe('pending');
    const dialog = h.get(n => n.props.role === 'dialog')!;
    active = dialog;
    h.instance.refreshPending(); await h.tick();
    expect(h.props.read).toHaveBeenCalledTimes(2);
    expect(h.panel.status).toBe('ready');
    expect(active).toBe(dialog);

    // Already ready -> refreshPending is a no-op
    h.instance.refreshPending(); await h.tick();
    expect(h.props.read).toHaveBeenCalledTimes(2);

    // Opened while list was temporarily unavailable -> refreshPending defers once through layout frame and auto-selects single candidate
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
      h.instance.close(); await h.tick();
      const only: MangaReadingCandidate = {kind: 'image', ordinal: 1, token: {}};
      h.props.list
        .mockReturnValueOnce({status: 'unavailable'} as never)
        .mockReturnValueOnce({status: 'unavailable'} as never)
        .mockReturnValueOnce({status: 'ready', items: [only]});
      h.props.read.mockResolvedValueOnce({status: 'ready', lines: [line('自动加载译文', 'Auto loaded')]});
      await h.instance.open(trusted); await h.tick();
      expect(h.panel.status).toBe('unavailable');
      h.instance.refreshPending();
      vi.advanceTimersByTime(50);
      await h.tick(); await h.tick();
      expect(h.panel.status).toBe('ready');
      expect(h.get(n => n.tag === 'pre' && n.text === '自动加载译文')).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retrySelected re-queries props.list() with fresh coordinator token and handles unavailable/missing/throwing lists', async () => {
    const {createMangaReadingCoordinator} = await import('@/src/features/image-translation/content/mangaReadingCoordinator');
    const source = {surface: {id: 'p1'}, identity: 'id-1', ordinal: 1, kind: 'image' as const};
    const source2 = {surface: {id: 'p2'}, identity: 'id-2', ordinal: 2, kind: 'image' as const};
    let shouldFail = true;
    const coord = createMangaReadingCoordinator({
      live: () => true,
      load: async () => shouldFail
        ? {status: 'error' as const}
        : {status: 'ready' as const, lines: [{text: '重试成功', sourceText: 'Retry OK', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}}]},
    });
    coord.update([source, source2]);
    const h = await mount();
    h.props.list.mockImplementation(() => coord.list() as never);
    h.props.read.mockImplementation((token: object, signal: AbortSignal) => coord.read(token, signal));
    await h.instance.open(trusted); await h.tick();
    h.button('图片 1')!.props.onClick(trusted);
    for (let i = 0; i < 4; i++) await h.tick();
    expect(h.panel.status).toBe('error');

    // Simulate list refresh issuing brand-new tokens (stale old token would fail coordinator validation)
    shouldFail = false;
    coord.invalidate();
    coord.update([source, source2]);
    h.button('刷新结果')!.props.onClick(trusted);
    for (let i = 0; i < 4; i++) await h.tick();
    expect(h.panel.status).toBe('ready');
    expect(h.get(n => n.tag === 'pre' && n.text === '重试成功')).toBeDefined();

    // Error state retry when list throws / returns unavailable / returns empty / returns non-matching items
    h.props.list.mockImplementationOnce(() => { throw new Error('boom'); });
    h.panel.status = 'error';
    h.panel.retrySelected(trusted); await h.tick();
    expect(h.panel.status).toBe('unavailable');

    h.props.list.mockImplementationOnce(() => ({status: 'unavailable'}) as never);
    h.panel.status = 'error';
    h.panel.retrySelected(trusted); await h.tick();
    expect(h.panel.status).toBe('unavailable');

    h.props.list.mockImplementationOnce(() => ({status: 'ready' as const, items: []}));
    h.panel.status = 'error';
    h.panel.retrySelected(trusted); await h.tick();
    expect(h.panel.status).toBe('noCandidates');

    h.props.list.mockImplementationOnce(() => ({status: 'ready' as const, items: [{kind: 'image' as const, ordinal: 2, token: {}}, {kind: 'image' as const, ordinal: 3, token: {}}]}));
    h.panel.selected = {kind: 'image', ordinal: 1, token: {}};
    h.panel.status = 'error';
    h.panel.retrySelected(trusted); await h.tick();
    expect(h.panel.selected).toBeNull();
    expect(h.panel.status).toBe('');
  });
});
