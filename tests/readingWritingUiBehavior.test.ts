import './helpers/vueDomFixture';
/**
 * @file tests/readingWritingUiBehavior.test.ts
 * 文件职责：运行阅读与写作小组件的真实 Vue 客户端模板、输入和键盘行为。
 * 主要内容：偏好草稿、语言过滤、语法/引文导航、词高亮、解释保存所有权和浮层资源清理。
 * 模块边界：DOM 布局、浏览器消息与观察器为受控端口，不复制组件方法或访问私有 setup。
 */
import {parseHTML} from 'linkedom';
import {createRenderer, h, nextTick, ref, shallowReactive, shallowRef, markRaw, type App, type Component} from 'vue';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {useWritingMenuNav} from '@/src/features/writing-assistant/ui/composables/useWritingMenuNav';
import {fallbackExecCopy, useWritingCopy} from '@/src/features/writing-assistant/ui/composables/useWritingCopy';
import {useWritingPanelKeyboard} from '@/src/features/writing-assistant/ui/composables/useWritingPanelKeyboard';
import {useWritingVersions} from '@/src/features/writing-assistant/ui/composables/useWritingVersions';
import type {WritingErrorCode} from '@/src/features/writing-assistant/types';
import WritingLanguagePicker from '@/src/features/writing-assistant/ui/WritingLanguagePicker.vue';
import WritingPopover from '@/src/features/writing-assistant/ui/WritingPopover.vue';
import WritingPanel from '@/src/features/writing-assistant/ui/WritingPanel.vue';
import SpeechFollowText from '@/src/features/selection-translation/ui/SpeechFollowText.vue';
import SentenceAnalysis from '@/src/features/reading-assistant/ui/SentenceAnalysis.vue';
import ReadingEvidence from '@/src/features/reading-assistant/ui/ReadingEvidence.vue';
import ReadingAnswer from '@/src/features/reading-assistant/ui/ReadingAnswer.vue';
import {buildReadingEvidence} from '@/src/core/harness/evidence';
import SavedExplanation from '@/src/features/vocabulary/ui/SavedExplanation.vue';
import CollectionEntry from '@/src/features/vocabulary/ui/CollectionEntry.vue';
import type {VocabularyEntry} from '@/src/features/vocabulary/learningModel';
import {describePartOfSpeech} from '@/src/core/language/partOfSpeech';
import type {WritingRequest, WritingResponse, WritingStreamMessage} from '@/src/features/writing-assistant/types';

const ports = vi.hoisted(() => ({
  send: vi.fn(),
  patch: vi.fn(),
  streams: [] as Array<{
    request: WritingRequest;
    onMessage: Set<(msg: WritingStreamMessage) => void>;
    onDisconnect: Set<() => void>;
    disconnected: boolean;
  }>,
  config: {
    on: true,
    theme: 'light',
    service: 'openai',
    to: 'en',
    model: {openai: 'gpt-4o-mini'},
    customModel: {},
    token: {openai: 'sk-test'},
    proxy: {},
    disabledTranslationServices: [],
    customOpenAIProviders: [],
    modelThinking: {},
    writing: {
      enabled: true,
      disabledDomains: [],
      service: '',
      model: '',
      language: 'target',
      referenceLanguage: 'off',
      length: 'auto',
      tone: 'auto',
      customPrompt: 'Keep it crisp.',
      writingHotkey: 'Alt+Shift+W',
    },
  } as any,
  subscribers: new Set<(next: any) => void>(),
}));

vi.mock('webextension-polyfill', () => ({
  default: {
    runtime: {
      getURL: (path: string) => `chrome-extension://test${path}`,
      sendMessage: ports.send,
      connect: () => {
        const entry = {
          request: null as unknown as WritingRequest,
          onMessage: new Set<(msg: WritingStreamMessage) => void>(),
          onDisconnect: new Set<() => void>(),
          disconnected: false,
        };
        return {
          onMessage: {
            addListener: (fn: any) => entry.onMessage.add(fn),
            removeListener: (fn: any) => entry.onMessage.delete(fn),
          },
          onDisconnect: {
            addListener: (fn: any) => entry.onDisconnect.add(fn),
            removeListener: (fn: any) => entry.onDisconnect.delete(fn),
          },
          postMessage: (request: WritingRequest) => {
            entry.request = request;
            ports.streams.push(entry);
          },
          disconnect: () => { entry.disconnected = true; },
        };
      },
    },
  },
}));
vi.mock('@/src/services/config/store', () => ({
  config: ports.config,
  requestConfigPatch: ports.patch,
  subscribeConfig: (listener: (next: any) => void) => {
    ports.subscribers.add(listener);
    return () => ports.subscribers.delete(listener);
  },
}));
vi.mock('@/src/ui/i18n', async () => {
  const {ref: vueRef} = await import('vue');
  return {
    useUiI18n: () => ({
      t: (key: string) => key,
      translateLegacy: (text: string) => text,
      language: vueRef('zh-CN'),
    }),
  };
});
let doc: Document, win: any;
const apps = new Set<App>();
const frames = new Map<number, FrameRequestCallback>();
let frameId = 0;
class ResizePort {
  static all: ResizePort[] = [];
  observe = vi.fn(); unobserve = vi.fn(); disconnect = vi.fn();
  constructor(readonly callback: ResizeObserverCallback) {ResizePort.all.push(this);}
}
class MutationPort {
  static all: MutationPort[] = [];
  observe = vi.fn(); disconnect = vi.fn();
  constructor(readonly callback: MutationCallback) {MutationPort.all.push(this);}
}
async function flush() {for(let i=0;i<4;i++) await nextTick();}
function flushFrames() {const pending=[...frames.values()]; frames.clear(); pending.forEach(callback=>callback(0));}
function rect(left:number, top:number, width:number, height:number): DOMRect {return {left,top,right:left+width,bottom:top+height,width,height,x:left,y:top,toJSON:()=>({})};}
beforeEach(() => {
  const parsed=parseHTML('<html><body><main></main></body></html>'); doc=parsed.document as unknown as Document; win=parsed.window;
  for(const key of ['Node','Element','HTMLElement','HTMLButtonElement','SVGElement','Event','MutationObserver']) vi.stubGlobal(key,win[key]);
  vi.stubGlobal('window',win); vi.stubGlobal('document',doc);
  vi.stubGlobal('requestAnimationFrame',(callback:FrameRequestCallback)=>{frames.set(++frameId,callback);return frameId;});
  vi.stubGlobal('cancelAnimationFrame',(id:number)=>frames.delete(id));
  vi.stubGlobal('ResizeObserver',ResizePort); vi.stubGlobal('MutationObserver',MutationPort);
  vi.stubGlobal('innerWidth',1000); vi.stubGlobal('innerHeight',800); vi.stubGlobal('visualViewport',undefined);
  ports.send.mockReset().mockResolvedValue(undefined);
  ports.patch.mockReset().mockResolvedValue(undefined);
  ports.streams.length = 0;
  Object.assign(ports.config, {
    on: true,
    theme: 'light',
    service: 'openai',
    to: 'en',
    model: {openai: 'gpt-4o-mini'},
    customModel: {},
    token: {openai: 'sk-test'},
    proxy: {},
    disabledTranslationServices: [],
    customOpenAIProviders: [],
    modelThinking: {},
    writing: {
      enabled: true,
      disabledDomains: [],
      service: '',
      model: '',
      language: 'target',
      referenceLanguage: 'off',
      length: 'auto',
      tone: 'auto',
      customPrompt: 'Keep it crisp.',
      writingHotkey: 'Alt+Shift+W',
    },
  });
  ResizePort.all=[]; MutationPort.all=[]; frames.clear(); frameId=0;
});
afterEach(async()=>{apps.forEach(app=>app.unmount()); apps.clear(); await flush(); frames.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals();});
function mount(component:Component, initial:Record<string,any>, wrapperClass='') {
  const props=shallowReactive(initial); const host=doc.createElement('div'); host.className=wrapperClass; doc.body.append(host);
  const renderer=createRenderer<Node,Element>({
    createElement:(tag,ns)=>markRaw(ns==='svg'?doc.createElementNS('http://www.w3.org/2000/svg',tag):doc.createElement(tag)),
    createText:text=>doc.createTextNode(text),createComment:text=>doc.createComment(text),
    insert:(node,parent,anchor)=>parent.insertBefore(node,anchor||null),remove:node=>node.parentNode?.removeChild(node),
    setText:(node,text)=>{node.nodeValue=text;},setElementText:(node,text)=>{node.textContent=text;},
    parentNode:node=>node.parentNode as Element|null,nextSibling:node=>node.nextSibling,setScopeId:(node,id)=>node.setAttribute(id,''),
    patchProp(node,key,old,value){
      if(/^on[A-Z]/u.test(key)){const type=key.slice(2).toLowerCase(); if(old)node.removeEventListener(type,old);if(value)node.addEventListener(type,value);}
      else if(key==='value') (node as HTMLInputElement).value=value??'';
      else if(key==='style') {const style=(node as HTMLElement).style;if(typeof value==='string')style.cssText=value;else {for(const k of Object.keys(old||{})) if(!(k in (value||{})))style.removeProperty(k);Object.assign(style,value||{});}}
      else if(value==null||value===false&&key==='disabled')node.removeAttribute(key);
      else node.setAttribute(key,String(value));
    },
    insertStaticContent(html,parent,anchor){const box=doc.createElement('div');box.innerHTML=html;const first=box.firstChild!,last=box.lastChild!;while(box.firstChild)parent.insertBefore(box.firstChild,anchor||null);return[first,last];},
  });
  const app=renderer.createApp({setup:()=>()=>h(component,props)});apps.add(app);app.mount(host);
  return {host,props,unmount(){app.unmount();apps.delete(app);}};
}
function button(host:Element,text:string){const found=[...host.querySelectorAll('button')].find(node=>node.textContent===text);expect(found).toBeTruthy();return found!;}
async function click(node:Element){expect(node.hasAttribute('disabled')).toBe(false);node.dispatchEvent(new win.Event('click',{bubbles:true,cancelable:true}));await flush();}
async function input(node:Element,value:string){(node as HTMLInputElement).value=value;node.dispatchEvent(new win.Event('input',{bubbles:true}));await flush();}
async function key(node:Element,value:string){const event=new win.Event('keydown',{bubbles:true,cancelable:true});Object.assign(event,{key:value});node.dispatchEvent(event);await flush();return event;}
const deferred=<T,>()=>{let resolve!:(value:T)=>void,reject!:(error:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};};

function sendStreamProgress(index: number, text: string) {
  const entry = ports.streams[index];
  expect(entry).toBeTruthy();
  for (const fn of entry.onMessage) fn({requestId: entry.request.requestId, type: 'progress', progress: {kind: 'text', text}});
}

function sendStreamResult(index: number, response: WritingResponse) {
  const entry = ports.streams[index];
  expect(entry).toBeTruthy();
  for (const fn of entry.onMessage) fn({requestId: entry.request.requestId, type: 'result', response});
}

describe('writing language picker and panel controls',()=>{
  it('auto-focuses search, filters languages, supports Arrow/Home/End/Enter/Escape keyboard nav and guards IME',async()=>{
    const select=vi.fn(),cancel=vi.fn();
    const focus=vi.spyOn(win.HTMLElement.prototype,'focus');
    const ui=mount(WritingLanguagePicker,{modelValue:'target',targetLabel:'Inherited Mandarin',onSelect:select,onCancel:cancel});
    await flush();
    const search=ui.host.querySelector('input')!;
    expect(focus.mock.contexts).toContain(search);

    await input(search,'Inherited');
    expect(ui.host.querySelectorAll('[role="option"]')).toHaveLength(1);
    await click(ui.host.querySelector('[role="option"]')!);
    expect(select).toHaveBeenCalledWith('target');

    await input(search,'not-a-language');
    expect(ui.host.querySelectorAll('[role="option"]')).toHaveLength(0);
    // ArrowDown on empty filtered list is a safe no-op
    await key(search,'ArrowDown');

    await input(search,'');
    const allOptions=[...ui.host.querySelectorAll('[role="option"]')];
    expect(allOptions.length).toBeGreaterThan(2);
    expect(allOptions[0].getAttribute('data-active')).toBe('true');

    // Non-navigation key is ignored cleanly
    await key(search,'a');
    await key(search,'ArrowDown');
    expect(ui.host.querySelectorAll('[role="option"]')[1].getAttribute('data-active')).toBe('true');
    await key(search,'End');
    const lastIdx=ui.host.querySelectorAll('[role="option"]').length-1;
    expect(ui.host.querySelectorAll('[role="option"]')[lastIdx].getAttribute('data-active')).toBe('true');
    await key(search,'ArrowDown');
    expect(ui.host.querySelectorAll('[role="option"]')[0].getAttribute('data-active')).toBe('true');
    await key(search,'ArrowUp');
    expect(ui.host.querySelectorAll('[role="option"]')[lastIdx].getAttribute('data-active')).toBe('true');
    await key(search,'Home');
    expect(ui.host.querySelectorAll('[role="option"]')[0].getAttribute('data-active')).toBe('true');

    // IME Enter is ignored
    const imeEvent=new win.Event('keydown',{bubbles:true,cancelable:true});
    Object.assign(imeEvent,{key:'Enter',isComposing:true,keyCode:229});
    search.dispatchEvent(imeEvent);await flush();
    expect(select).toHaveBeenCalledTimes(1);

    // Regular Enter selects active option
    await key(search,'ArrowDown');
    await key(search,'Enter');
    expect(select).toHaveBeenCalledTimes(2);

    // Escape cancels dropdown
    await key(search,'Escape');
    expect(cancel).toHaveBeenCalledOnce();

    // Mouse hover syncs active option & reference mode/disabled/unmatched state work
    const secondOpt=ui.host.querySelectorAll('[role="option"]')[1] as HTMLElement;
    secondOpt.dispatchEvent(new win.Event('mouseenter',{bubbles:true}));await flush();
    expect(secondOpt.getAttribute('data-active')).toBe('true');
    ui.props.reference=true;ui.props.modelValue='missing';await flush();
    await input(search,'off');
    expect(ui.host.querySelectorAll('[role="option"]').length).toBeGreaterThanOrEqual(1);
    await input(search,'');
    ui.props.modelValue='ui';await flush();
    expect(ui.host.querySelector('[aria-selected="true"]')?.textContent).toContain('Inherited Mandarin');
    ui.props.disabled=true;await flush();
    expect(ui.host.querySelector('[role="option"]')?.hasAttribute('disabled')).toBe(true);
    await key(search,'Enter');
    expect(select).toHaveBeenCalledTimes(2);

    // Auto flip-up when near bottom of viewport + left-align when near left edge + explicit flipUp prop
    ui.host.getBoundingClientRect=()=>rect(10,600,120,28);
    ui.props.flipUp=undefined;await flush();
    const bottomUi=mount(WritingLanguagePicker,{modelValue:'target',targetLabel:'Mandarin'});
    bottomUi.host.getBoundingClientRect=()=>rect(10,650,120,28);
    const flipHost=doc.createElement('div');
    flipHost.getBoundingClientRect=()=>rect(10,650,120,28);
    const dropdown=ui.host.querySelector('.writing-language-dropdown')!;
    ui.props.flipUp=true;await flush();
    expect(dropdown.classList.contains('is-flip-up')).toBe(true);
    expect(dropdown.classList.contains('is-align-left')).toBe(true);
    ui.props.flipUp=false;await flush();
    expect(dropdown.classList.contains('is-flip-up')).toBe(false);
    // Test visualViewport height/width/offsets + resize/scroll listeners + null guards
    const vp=new win.EventTarget();Object.assign(vp,{offsetLeft:0,offsetTop:0,width:700,height:700});
    Object.defineProperty(win,'visualViewport',{configurable:true,value:vp});
    const autoFlipUi=mount(WritingLanguagePicker,{modelValue:'target',targetLabel:'Mandarin'});
    autoFlipUi.host.getBoundingClientRect=()=>rect(300,520,120,28);
    win.dispatchEvent(new win.Event('resize'));await flush();
    expect(autoFlipUi.host.querySelector('.writing-language-dropdown')?.classList.contains('is-flip-up')).toBe(true);
    expect(autoFlipUi.host.querySelector('.writing-language-dropdown')?.classList.contains('is-align-left')).toBe(false);
    // On narrow 340px viewport with button near right edge, spaceRight < spaceLeft -> stays right-aligned (no right overflow)
    Object.assign(vp,{width:340});
    autoFlipUi.host.getBoundingClientRect=()=>rect(200,100,40,28);
    vp.dispatchEvent(new win.Event('scroll'));await flush();
    expect(autoFlipUi.host.querySelector('.writing-language-dropdown')?.classList.contains('is-align-left')).toBe(false);
    // ArrowDown followed immediately by empty search covers scrollActiveIntoView null-active guard
    const autoSearch=autoFlipUi.host.querySelector('input')!;
    const downEv=new win.Event('keydown',{bubbles:true,cancelable:true});Object.assign(downEv,{key:'ArrowDown'});
    autoSearch.dispatchEvent(downEv);
    (autoSearch as HTMLInputElement).value='no-match-xyz';autoSearch.dispatchEvent(new win.Event('input',{bubbles:true}));
    await flush();
    // Detaching dropdown before resize covers updatePlacement missing-parent guard
    const detachedDropdown=autoFlipUi.host.querySelector('.writing-language-dropdown')!;
    detachedDropdown.remove();
    win.dispatchEvent(new win.Event('resize'));await flush();
    bottomUi.unmount();autoFlipUi.unmount();
  });

  it('never auto-burns tokens on open, focuses composer only after @positioned, and runs session-only quick chips without mutating global config',async()=>{
    const anchor=doc.createElement('button');doc.querySelector('main')!.append(anchor);anchor.getBoundingClientRect=()=>rect(100,400,80,32);
    const applyDraft=vi.fn();
    const focus=vi.spyOn(win.HTMLElement.prototype,'focus');
    const ui=mount(WritingPanel,{
      active:true,
      anchor,
      sessionKey:1,
      initialDraft:'Original draft text',
      initialContext:'Thread discussion context',
      initialIntent:'polish',
      site:'github',
      hasSelection:true,
      truncated:true,
      dark:true,
      applyDraft,
    });
    const popover=ui.host.querySelector('.writing-popover') as HTMLElement;
    popover.getBoundingClientRect=()=>rect(0,0,500,180);
    await flush();

    // Zero LLM calls on open!
    expect(ports.streams).toHaveLength(0);
    const composer=ui.host.querySelector('.writing-composer textarea') as HTMLTextAreaElement;
    // Composer is NOT focused before popover emits @positioned
    expect(focus.mock.contexts).not.toContain(composer);

    // Flush positioning frame -> emits @positioned -> focuses composer
    flushFrames();await flush();
    expect(focus.mock.contexts).toContain(composer);

    // Dark mode applies both .is-dark and .fr-dark-theme (for ReadingAnswer dark tokens)
    const panelEl=ui.host.querySelector('.writing-panel')!;
    expect(panelEl.classList.contains('is-dark')).toBe(true);
    expect(panelEl.classList.contains('fr-dark-theme')).toBe(true);
    // Truncated notice shown
    expect(ui.host.textContent).toContain('inputWriting.writing.panelDraftTruncated');

    // Pre-draft contextual chips present
    expect(ui.host.querySelector('[data-chip-id="reply"]')).toBeTruthy();
    expect(ui.host.querySelector('[data-chip-id="polish"]')).toBeTruthy();
    expect(ui.host.querySelector('[data-chip-id="continue"]')).toBeTruthy();
    expect(ui.host.querySelector('[data-chip-id="translate"]')).toBeTruthy();

    // Click 1-click chip -> shows skeleton shimmer before first token (no duplicate streaming label inside preview)
    await click(ui.host.querySelector('[data-chip-id="polish"]')!);
    expect(ui.host.querySelector('.writing-skeleton')).toBeTruthy();
    expect(ports.streams).toHaveLength(1);
    expect(ports.streams[0].request).toEqual(expect.objectContaining({
      purpose:'main',
      intent:'polish',
      site:'github',
      customPrompt:'Keep it crisp.',
    }));

    // rAF-throttled streaming progress
    sendStreamProgress(0,'Polished ');
    sendStreamProgress(0,'Polished version 1');
    flushFrames();await flush();
    expect(ui.host.querySelector('.writing-preview')?.textContent).toContain('Polished version 1');

    // Complete stream -> NO automatic 2nd LLM call because referenceLanguage defaults to 'off'
    sendStreamResult(0,{success:true,text:'Polished version 1',service:'openai',model:'gpt-4o-mini'});
    await flush();
    expect(ports.streams).toHaveLength(1);
    expect(ui.host.querySelector('.writing-version-label')?.textContent).toContain('1/1 · inputWriting.writing.actionPolish');

    // Post-draft refinement chip (session-only! NEVER calls requestConfigPatch or mutates global config)
    const beforeTone=ports.config.writing.tone;
    const beforeLength=ports.config.writing.length;
    await click(ui.host.querySelector('[data-chip-id="formal"]')!);
    expect(ports.streams).toHaveLength(2);
    expect(ports.streams[1].request.tone).toBe('professional');
    expect(ports.patch).not.toHaveBeenCalled();
    expect(ports.config.writing.tone).toBe(beforeTone);
    expect(ports.config.writing.length).toBe(beforeLength);
    sendStreamResult(1,{success:true,text:'Formal polished reply',service:'openai',model:'gpt-4o-mini'});
    await flush();
    expect(ui.host.querySelector('.writing-version-label')?.textContent).toContain('2/2 · inputWriting.writing.actionFormal');
    expect(ui.host.querySelector('[data-chip-id="formal"]')?.classList.contains('is-active')).toBe(true);

    // On-demand reference translation toggle fires purpose:'reference' ONLY when clicked
    await click(ui.host.querySelector('.writing-ref-toggle')!);
    expect(ports.streams).toHaveLength(3);
    expect(ports.streams[2].request).toEqual(expect.objectContaining({purpose:'reference',intent:'translate',language:'zh-Hans'}));
    sendStreamResult(2,{success:true,text:'正式润色回复',service:'openai',model:'gpt-4o-mini'});
    await flush();
    expect(ui.host.querySelector('[data-writing-reference]')?.textContent).toContain('正式润色回复');

    // When hasSelection is true, primary button action is replace-selection; menu covers replace, append, bilingual
    await click(button(ui.host,'inputWriting.writing.insertSelection'));
    expect(applyDraft).toHaveBeenLastCalledWith('Formal polished reply','replace-selection');
    await click(ui.host.querySelector('.writing-insert-toggle')!);
    await click(button(ui.host,'inputWriting.writing.insertReplace'));
    expect(applyDraft).toHaveBeenLastCalledWith('Formal polished reply','replace');
    await click(ui.host.querySelector('.writing-insert-toggle')!);
    await click(button(ui.host,'inputWriting.writing.insertAppend'));
    expect(applyDraft).toHaveBeenLastCalledWith('Formal polished reply','append');
    await click(ui.host.querySelector('.writing-insert-toggle')!);
    await click(button(ui.host,'inputWriting.writing.insertBilingual'));
    expect(applyDraft).toHaveBeenLastCalledWith('Formal polished reply\n\n正式润色回复','replace');

    // Inline language picker changes session language WITHOUT mutating global config
    await click(ui.host.querySelector('.writing-lang-pill')!);
    expect(ui.host.querySelector('.writing-language-dropdown')).toBeTruthy();
    const langSearch=ui.host.querySelector('.writing-language-dropdown input')!;
    await input(langSearch,'ja');
    await key(langSearch,'Enter');
    expect(ports.patch).not.toHaveBeenCalled();
    expect(ports.config.writing.language).toBe('target');
    expect(ports.streams).toHaveLength(4);
    expect(ports.streams[3].request).toEqual(expect.objectContaining({intent:'translate',language:'ja'}));
  });

  it('handles Enter vs Shift+Enter, IME guard, layered Escape, Tab focus trap, copy fallback, header menu and structured error auto-clear',async()=>{
    const anchor=doc.createElement('button');doc.querySelector('main')!.append(anchor);anchor.getBoundingClientRect=()=>rect(100,400,80,32);
    const close=vi.fn(),hideOnSite=vi.fn();
    const ui=mount(WritingPanel,{
      active:true,
      anchor,
      sessionKey:2,
      initialDraft:'',
      initialContext:'',
      initialIntent:'draft',
      onClose:close,
      onHideOnSite:hideOnSite,
    });
    const popover=ui.host.querySelector('.writing-popover') as HTMLElement;
    popover.getBoundingClientRect=()=>rect(0,0,500,180);
    await flush();flushFrames();await flush();

    // Without context, pre-draft chip is actionDraft:
    // Clicking when composer is empty focuses composer without firing an empty invalid-request!
    const draftChip=ui.host.querySelector('[data-chip-id="draft"]')!;
    expect(draftChip).toBeTruthy();
    const composer=ui.host.querySelector('.writing-composer textarea') as HTMLTextAreaElement;
    const composerFocus=vi.spyOn(composer,'focus');
    await click(draftChip);
    expect(ports.streams).toHaveLength(0);
    expect(composerFocus).toHaveBeenCalledWith({preventScroll:true});

    // Clicking actionDraft AFTER typing an instruction submits that instruction (not empty!)
    await input(composer,'Write a welcome note');
    await click(draftChip);
    expect(ports.streams).toHaveLength(1);
    expect(ports.streams[0].request).toEqual(expect.objectContaining({
      intent:'draft',
      instruction:'Write a welcome note',
    }));

    // Shift+Enter and IME Enter do NOT submit
    await input(composer,'Another note');
    const shiftEnter=new win.Event('keydown',{bubbles:true,cancelable:true});
    Object.assign(shiftEnter,{key:'Enter',shiftKey:true});
    composer.dispatchEvent(shiftEnter);await flush();
    expect(ports.streams).toHaveLength(1);

    const imeEnter=new win.Event('keydown',{bubbles:true,cancelable:true});
    Object.assign(imeEnter,{key:'Enter',isComposing:true,keyCode:229});
    composer.dispatchEvent(imeEnter);await flush();
    expect(ports.streams).toHaveLength(1);

    // Layered Escape: language picker / header menu -> stop stream (keeping partial text!) -> close panel
    await click(ui.host.querySelector('.writing-more-trigger')!);
    expect(ui.host.querySelector('.writing-menu')).toBeTruthy();
    await key(ui.host.querySelector('.writing-panel')!,'Escape');
    expect(ui.host.querySelector('.writing-menu')).toBeNull();
    expect(close).not.toHaveBeenCalled();

    // Stream partial text then Escape stops stream & keeps partial text
    sendStreamProgress(0,'Partial streamed text');
    flushFrames();await flush();
    await key(ui.host.querySelector('.writing-panel')!,'Escape');
    expect(ports.streams[0].disconnected).toBe(true);
    expect(ui.host.querySelector('.writing-preview')?.textContent).toContain('Partial streamed text');
    expect(close).not.toHaveBeenCalled();

    // Copy-only mode (no applyDraft) shows honest copyHintRichEditor + execCommand fallback
    expect(ui.host.textContent).toContain('inputWriting.writing.copyHintRichEditor');
    const execCopy=vi.fn(()=>true);
    Object.defineProperty(doc,'execCommand',{configurable:true,value:execCopy});
    vi.stubGlobal('navigator',{clipboard:{writeText:vi.fn().mockRejectedValue(new Error('denied'))}});
    await click(button(ui.host,'inputWriting.writing.copyToPaste'));
    expect(execCopy).toHaveBeenCalledWith('copy');
    expect(ui.host.textContent).toContain('inputWriting.writing.copied');

    // Header menu triggers hideOnSite and deep-linked openSettings
    await click(ui.host.querySelector('.writing-more-trigger')!);
    await click(button(ui.host,'inputWriting.writing.hideOnSite'));
    expect(hideOnSite).toHaveBeenCalledOnce();
    await click(ui.host.querySelector('.writing-more-trigger')!);
    await click(button(ui.host,'inputWriting.writing.openSettings'));
    expect(ports.send).toHaveBeenCalledWith({
      type:'openOptionsPage',
      section:'settings-writing',
      target:'writing-assistant-settings',
    });

    // Structured credential error displays settings button and auto-clears immediately when config updates
    await click(ui.host.querySelector('[data-chip-id="shorten"]')!);
    sendStreamResult(1,{success:false,error:'Missing API key',errorCode:'credential'});
    await flush();
    expect(ui.host.querySelector('.writing-error')?.textContent).toContain('inputWriting.writing.openSettings');
    for(const listener of ports.subscribers) listener({...ports.config,token:{openai:'sk-updated'}});
    await flush();
    expect(ui.host.querySelector('.writing-error')).toBeNull();

    // Tab focus trap wraps focus inside dialog
    const focus=vi.spyOn(win.HTMLElement.prototype,'focus');
    const panelEl=ui.host.querySelector('.writing-panel')!;
    const tabEvent=await key(panelEl,'Tab');
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(focus).toHaveBeenCalled();

    // Final Escape closes panel
    await key(panelEl,'Escape');
    expect(close).toHaveBeenCalledOnce();
  });

  it('covers setup card, context drawer, version navigation, edit toggle, regenerate, retry, menu keyboard nav and error handling',async()=>{
    const anchor=doc.createElement('button');doc.querySelector('main')!.append(anchor);anchor.getBoundingClientRect=()=>rect(100,400,80,32);

    // Setup card when service is unsupported
    ports.config.service='unsupported-service';
    const focus=vi.spyOn(win.HTMLElement.prototype,'focus');
    const setupUi=mount(WritingPanel,{active:true,anchor,sessionKey:10});
    const setupPopover=setupUi.host.querySelector('.writing-popover') as HTMLElement;
    setupPopover.getBoundingClientRect=()=>rect(0,0,500,180);
    await flush();flushFrames();await flush();
    expect(setupUi.host.querySelector('.writing-setup')).toBeTruthy();
    expect(focus.mock.contexts).toContain(setupUi.host.querySelector('.writing-setup .primary'));
    ports.send.mockRejectedValueOnce(new Error('options unavailable'));
    await click(setupUi.host.querySelector('.writing-setup .primary')!);
    setupUi.unmount();

    // Ready panel with context, versions, edit mode, regenerate, retry and async applyDraft fallback
    ports.config.service='openai';
    const applyDraft=vi.fn(async ()=>'Editor changed');
    const writeText=vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator',{clipboard:{writeText}});
    const ui=mount(WritingPanel,{
      active:true,
      anchor,
      sessionKey:11,
      initialDraft:'Initial draft',
      initialContext:'Some discussion context',
      initialIntent:'reply',
      plainTextOutput:true,
      applyDraft,
    });
    const popover=ui.host.querySelector('.writing-popover') as HTMLElement;
    popover.getBoundingClientRect=()=>rect(0,0,500,180);
    await flush();flushFrames();await flush();

    // Context drawer toggle adds .is-active + Escape closes it
    await click(ui.host.querySelector('.writing-context-pill')!);
    expect(ui.host.querySelector('.writing-context-pill')?.classList.contains('is-active')).toBe(true);
    expect(ui.host.querySelector('.writing-context-editor')).toBeTruthy();
    await key(ui.host.querySelector('.writing-panel')!,'Escape');
    expect(ui.host.querySelector('.writing-context-editor')).toBeNull();

    // Generate v1 & v2 then switch versions + toggle edit mode
    await click(ui.host.querySelector('[data-chip-id="reply"]')!);
    sendStreamResult(0,{success:true,text:'**First** draft',service:'openai',model:'gpt-4o-mini'});
    await flush();
    await click(ui.host.querySelector('[title="inputWriting.writing.regenerate"]')!);
    sendStreamResult(1,{success:true,text:'Second draft',service:'openai',model:'gpt-4o-mini'});
    await flush();
    expect(ui.host.querySelector('.writing-version-label')?.textContent).toContain('2/2');

    // Switch back to v1 and forward to v2 with distinct aria-labels
    const versionBtns=ui.host.querySelectorAll('.writing-versions button');
    expect(versionBtns[0].getAttribute('aria-label')).toBe('上一版');
    expect(versionBtns[1].getAttribute('aria-label')).toBe('下一版');
    await click(versionBtns[0]);
    expect(ui.host.querySelector('.writing-version-label')?.textContent).toContain('1/2');
    await click(versionBtns[1]);
    expect(ui.host.querySelector('.writing-version-label')?.textContent).toContain('2/2');

    // Edit mode toggle and Escape exits edit mode
    await click(ui.host.querySelector('[title="inputWriting.writing.edit"]')!);
    const editor=ui.host.querySelector('.writing-output-editor') as HTMLTextAreaElement;
    expect(editor).toBeTruthy();
    await input(editor,'Edited second draft');
    await key(ui.host.querySelector('.writing-panel')!,'Escape');
    expect(ui.host.querySelector('.writing-output-editor')).toBeNull();
    expect(ui.host.querySelector('.writing-preview')?.textContent).toContain('Edited second draft');

    // Clipboard writeText success + plainTextOutput strip
    await click(ui.host.querySelector('[title="inputWriting.writing.copy"]')!);
    expect(writeText).toHaveBeenCalledWith('Edited second draft');

    // Async apply failure surfaces error with 1-click Copy button that copies & clears error; also covers double-click guard & close clearing notice
    const pendingApply=deferred<string>();
    applyDraft.mockImplementationOnce(()=>pendingApply.promise);
    const insertBtn=button(ui.host,'inputWriting.writing.insertReplace');
    insertBtn.dispatchEvent(new win.Event('click',{bubbles:true}));
    await flush();
    expect(insertBtn.hasAttribute('disabled')).toBe(true);
    // Second click while applying is ignored
    insertBtn.dispatchEvent(new win.Event('click',{bubbles:true}));
    expect(applyDraft).toHaveBeenCalledTimes(1);
    pendingApply.resolve('Editor changed');
    await flush();
    expect(ui.host.querySelector('.writing-error')?.textContent).toContain('Editor changed');
    const errorCopyBtn=ui.host.querySelector('.writing-error .writing-link-btn')!;
    expect(errorCopyBtn.textContent).toBe('inputWriting.writing.copy');
    await click(errorCopyBtn);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(ui.host.querySelector('.writing-error')).toBeNull();
    // Closing panel within 1.5s clears copied notice so reopening never shows stale feedback
    expect(ui.host.querySelector('.writing-notice')?.textContent).toContain('inputWriting.writing.copied');
    ui.props.active=false;await flush();
    ui.props.active=true;await flush();
    expect(ui.host.querySelector('.writing-notice')).toBeNull();

    // richMediaProtected mode defaults to safe append, hides replace/replace-selection, and error-bar Copy preserves bilingual text
    const protectedApply=vi.fn(async ()=>'Managed paste failed');
    const protectedUi=mount(WritingPanel,{
      active:true,
      anchor,
      sessionKey:13,
      initialDraft:'Draft with link',
      hasSelection:true,
      richMediaProtected:true,
      applyDraft:protectedApply,
    });
    const protectedPopover=protectedUi.host.querySelector('.writing-popover') as HTMLElement;
    protectedPopover.getBoundingClientRect=()=>rect(0,0,500,180);
    await flush();flushFrames();await flush();
    await click(protectedUi.host.querySelector('[data-chip-id="polish"]')!);
    sendStreamResult(ports.streams.length-1,{success:true,text:'Safe appended text',service:'openai',model:'gpt-4o-mini'});
    await flush();
    expect(button(protectedUi.host,'inputWriting.writing.insertAppend')).toBeTruthy();
    await click(protectedUi.host.querySelector('.writing-ref-toggle')!);
    sendStreamResult(ports.streams.length-1,{success:true,text:'安全追加译文',service:'openai',model:'gpt-4o-mini'});
    await flush();
    await click(protectedUi.host.querySelector('.writing-insert-toggle')!);
    expect([...protectedUi.host.querySelectorAll('.writing-insert-menu button')].map(b=>b.textContent)).toEqual([
      'inputWriting.writing.insertAppend',
      'inputWriting.writing.insertBilingual',
    ]);
    await click(button(protectedUi.host,'inputWriting.writing.insertBilingual'));
    expect(protectedApply).toHaveBeenCalledWith('Safe appended text\n\n安全追加译文','append');
    await click(protectedUi.host.querySelector('.writing-error .writing-link-btn')!);
    expect(writeText).toHaveBeenLastCalledWith('Safe appended text\n\n安全追加译文');
    protectedUi.unmount();

    // Network error + Retry
    const beforeNetworkStreams=ports.streams.length;
    await click(ui.host.querySelector('[data-chip-id="expand"]')!);
    sendStreamResult(beforeNetworkStreams,{success:false,error:'Network failed',errorCode:'network'});
    await flush();
    expect(ui.host.querySelector('.writing-error')?.textContent).toContain('Network failed');
    await click(button(ui.host,'inputWriting.input.tooltipRetry'));
    expect(ports.streams).toHaveLength(beforeNetworkStreams+2);
    sendStreamResult(beforeNetworkStreams+1,{success:false,error:'Stopped',cancelled:true});
    await flush();
    expect(ui.host.querySelector('.writing-notice')?.textContent).toContain('Stopped');

    // Header menu ArrowDown/ArrowUp/Escape keyboard nav and Tab bubbles to panel trap
    await click(ui.host.querySelector('.writing-more-trigger')!);
    const menu=ui.host.querySelector('.writing-menu')!;
    await key(menu,'ArrowDown');
    await key(menu,'ArrowUp');
    const menuTab=await key(menu,'Tab');
    expect(menuTab.defaultPrevented).toBe(true);
    await key(menu,'Escape');
    expect(ui.host.querySelector('.writing-menu')).toBeNull();

    // Opening header menu before @positioned fires does NOT get focus stolen by composer
    const raceUi=mount(WritingPanel,{active:true,anchor,sessionKey:12,initialDraft:'Race check'});
    const racePopover=raceUi.host.querySelector('.writing-popover') as HTMLElement;
    racePopover.getBoundingClientRect=()=>rect(0,0,500,180);
    await flush();
    await click(raceUi.host.querySelector('.writing-more-trigger')!);
    expect(raceUi.host.querySelector('.writing-menu')).toBeTruthy();
    const raceComposer=raceUi.host.querySelector('.writing-composer textarea') as HTMLTextAreaElement;
    focus.mockClear();
    flushFrames();await flush();
    expect(focus.mock.contexts).not.toContain(raceComposer);
    expect(raceUi.host.querySelector('.writing-menu')).toBeTruthy();
    raceUi.unmount();
  });

  it('hides context pill when context is empty, clears context in one click, shows selection/reply starters, replays prompt on regenerate, and supports Cmd/Ctrl+Enter insert',async()=>{
    const anchor=doc.createElement('button');doc.querySelector('main')!.append(anchor);anchor.getBoundingClientRect=()=>rect(100,400,80,32);

    // 1) Draft-only without context: context pill is hidden; selection hint is visible before generation
    const draftOnlyUi=mount(WritingPanel,{
      active:true,
      anchor,
      sessionKey:20,
      initialDraft:'Selected snippet',
      initialContext:'',
      hasSelection:true,
    });
    const draftOnlyPopover=draftOnlyUi.host.querySelector('.writing-popover') as HTMLElement;
    draftOnlyPopover.getBoundingClientRect=()=>rect(0,0,500,180);
    await flush();flushFrames();await flush();
    expect(draftOnlyUi.host.querySelector('.writing-context-pill')).toBeNull();
    expect(draftOnlyUi.host.querySelector('.writing-selection-hint')?.textContent).toContain('inputWriting.writing.selectionReady');
    draftOnlyUi.unmount();

    // 2) Context-only empty editor: offers reply, brief reply, and formal reply starters; 1-click Clear empties context; custom prompt regenerate replays original prompt; Cmd/Ctrl+Enter inserts
    const applyDraft=vi.fn();
    const ui=mount(WritingPanel,{
      active:true,
      anchor,
      sessionKey:21,
      initialDraft:'',
      initialContext:'PR diff discussion context',
      initialIntent:'reply',
      applyDraft,
    });
    const popover=ui.host.querySelector('.writing-popover') as HTMLElement;
    popover.getBoundingClientRect=()=>rect(0,0,500,180);
    await flush();flushFrames();await flush();

    expect(ui.host.querySelector('[data-chip-id="reply"]')).toBeTruthy();
    expect(ui.host.querySelector('[data-chip-id="reply-short"]')).toBeTruthy();
    expect(ui.host.querySelector('[data-chip-id="reply-formal"]')).toBeTruthy();
    const composer=ui.host.querySelector('.writing-composer textarea') as HTMLTextAreaElement;
    expect(composer.getAttribute('placeholder')).toBe('inputWriting.writing.panelPlaceholder');

    // Open context drawer -> shows count and 1-click Clear button
    await click(ui.host.querySelector('.writing-context-pill')!);
    expect(ui.host.querySelector('.writing-context-count')?.textContent).toBe(String('PR diff discussion context'.length));
    await click(ui.host.querySelector('.writing-context-clear')!);
    expect(ui.host.querySelector('.writing-context-editor')).toBeNull();
    expect(ui.host.querySelector('.writing-context-pill')).toBeNull();

    // Submit custom instruction -> complete -> placeholder switches to refine -> regenerate replays original instruction!
    await input(composer,'Thank the author and ask for unit tests');
    await key(composer,'Enter');
    expect(ports.streams).toHaveLength(1);
    expect(ports.streams[0].request).toEqual(expect.objectContaining({
      intent:'reply',
      instruction:'Thank the author and ask for unit tests',
      draft:'',
    }));
    sendStreamResult(0,{success:true,text:'Thanks for the PR! Please add tests.',service:'openai',model:'gpt-4o-mini'});
    await flush();
    expect(composer.getAttribute('placeholder')).toBe('inputWriting.writing.panelRefinePlaceholder');

    await click(ui.host.querySelector('[title="inputWriting.writing.regenerate"]')!);
    expect(ports.streams).toHaveLength(2);
    expect(ports.streams[1].request).toEqual(expect.objectContaining({
      intent:'reply',
      instruction:'Thank the author and ask for unit tests',
      draft:'',
    }));
    sendStreamResult(1,{success:true,text:'Great PR! Could you include unit tests?',service:'openai',model:'gpt-4o-mini'});
    await flush();

    // Disabled bilingual menu item explains how to enable it via title
    await click(ui.host.querySelector('.writing-insert-toggle')!);
    const bilingualBtn=button(ui.host,'inputWriting.writing.insertBilingual');
    expect(bilingualBtn.disabled).toBe(true);
    expect(bilingualBtn.getAttribute('title')).toBe('inputWriting.writing.insertBilingualHint');
    await key(ui.host.querySelector('.writing-panel')!,'Escape');

    // Cmd/Ctrl+Enter quick-inserts when composer is empty
    const panelEl=ui.host.querySelector('.writing-panel')!;
    const quickInsert=new win.Event('keydown',{bubbles:true,cancelable:true});
    Object.assign(quickInsert,{key:'Enter',ctrlKey:true});
    panelEl.dispatchEvent(quickInsert);
    await flush();
    expect(quickInsert.defaultPrevented).toBe(true);
    expect(applyDraft).toHaveBeenCalledWith('Great PR! Could you include unit tests?','replace');
    ui.unmount();

    // Copy-only mode Cmd/Ctrl+Enter copies instead of calling applyDraft
    const writeText=vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator',{clipboard:{writeText}});
    const copyUi=mount(WritingPanel,{
      active:true,
      anchor,
      sessionKey:22,
      initialDraft:'Hello',
    });
    const copyPopover=copyUi.host.querySelector('.writing-popover') as HTMLElement;
    copyPopover.getBoundingClientRect=()=>rect(0,0,500,180);
    await flush();flushFrames();await flush();
    await click(copyUi.host.querySelector('[data-chip-id="polish"]')!);
    sendStreamResult(2,{success:true,text:'Hello there!',service:'openai',model:'gpt-4o-mini'});
    await flush();
    const copyQuick=new win.Event('keydown',{bubbles:true,cancelable:true});
    Object.assign(copyQuick,{key:'Enter',metaKey:true});
    copyUi.host.querySelector('.writing-panel')!.dispatchEvent(copyQuick);
    await flush();
    expect(writeText).toHaveBeenCalledWith('Hello there!');
    copyUi.unmount();
  });

  it('preserves typed composer instruction on starter chips and offers one-click retry on unexpected external cancellation',async()=>{
    const anchor=doc.createElement('button');doc.querySelector('main')!.append(anchor);anchor.getBoundingClientRect=()=>rect(100,400,80,32);
    const ui=mount(WritingPanel,{
      active:true,
      anchor,
      sessionKey:23,
      initialDraft:'Initial reply draft',
      initialContext:'Thread context',
      initialIntent:'reply',
    });
    const popover=ui.host.querySelector('.writing-popover') as HTMLElement;
    popover.getBoundingClientRect=()=>rect(0,0,500,180);
    await flush();flushFrames();await flush();

    const composer=ui.host.querySelector('.writing-composer textarea') as HTMLTextAreaElement;
    await input(composer,'Keep it polite and mention Friday');
    await click(ui.host.querySelector('[data-chip-id="polish"]')!);
    expect(ports.streams).toHaveLength(1);
    expect(ports.streams[0].request).toEqual(expect.objectContaining({
      intent:'polish',
      draft:'Initial reply draft',
      instruction:'Keep it polite and mention Friday',
    }));

    // Unexpected external cancellation keeps .writing-notice AND exposes one-click Retry
    sendStreamResult(0,{success:false,error:'已停止生成',cancelled:true});
    await flush();
    expect(ui.host.querySelector('.writing-notice')?.textContent).toContain('已停止生成');
    const retryBtn=ui.host.querySelector('.writing-notice .writing-link-btn') as HTMLButtonElement;
    expect(retryBtn?.textContent).toBe('inputWriting.input.tooltipRetry');

    await click(retryBtn);
    expect(ports.streams).toHaveLength(2);
    expect(ports.streams[1].request).toEqual(expect.objectContaining({
      intent:'polish',
      draft:'Initial reply draft',
      instruction:'Keep it polite and mention Friday',
    }));
    sendStreamResult(1,{success:true,text:'Polished Friday reply',service:'openai',model:'gpt-4o-mini'});
    await flush();
    expect(composer.value).toBe('');
    expect(ui.host.querySelector('.writing-notice')).toBeNull();
    expect(ui.host.querySelector('.writing-preview')?.textContent).toContain('Polished Friday reply');
    ui.unmount();
  });

  it('keeps an unused typed composer instruction intact when clicking the translate starter chip',async()=>{
    const anchor=doc.createElement('button');doc.querySelector('main')!.append(anchor);anchor.getBoundingClientRect=()=>rect(100,400,80,32);
    const ui=mount(WritingPanel,{
      active:true,
      anchor,
      sessionKey:24,
      initialDraft:'Original draft to translate',
      initialContext:'Thread context',
      initialIntent:'reply',
    });
    const popover=ui.host.querySelector('.writing-popover') as HTMLElement;
    popover.getBoundingClientRect=()=>rect(0,0,500,180);
    await flush();flushFrames();await flush();

    const composer=ui.host.querySelector('.writing-composer textarea') as HTMLTextAreaElement;
    await input(composer,'Keep this unsent note');
    await click(ui.host.querySelector('[data-chip-id="translate"]')!);
    expect(ports.streams).toHaveLength(1);
    expect(ports.streams[0].request).toEqual(expect.objectContaining({
      intent:'translate',
      draft:'Original draft to translate',
      instruction:'',
    }));
    sendStreamResult(0,{success:true,text:'待翻译的原始草稿',service:'openai',model:'gpt-4o-mini'});
    await flush();
    expect(composer.value).toBe('Keep this unsent note');
    expect(ui.host.querySelector('.writing-preview')?.textContent).toContain('待翻译的原始草稿');
    ui.unmount();
  });
});

describe('reading source evidence and progress',()=>{
  it('renders rich answer blocks safely and retains evidence inside a grammar table',async()=>{
    const sourceText='Practice helps.';const sources=buildReadingEvidence(sourceText,'');const locate=vi.fn(()=> 'located' as const);
    const text=[
      '# Overview','', '### Details','', '> **Important** context','',
      '```html','<script>alert(1)</script>','```','',
      '3. first item','4. second item','', '- unordered item','',
      '[[external]] Background. [[cite:invented|Unverified text.]]','',
      '| Text | POS | Role | Meaning |','| --- | --- | --- | --- |',
      '| Practice | noun | subject | Practice |',
      `| helps | verb | predicate | Useful [[cite:${sources[0].id}|Practice helps.]] |`,
    ].join('\n');
    const ui=mount(ReadingAnswer,{text,sourceText,evidenceSources:sources,locateEvidence:locate});await flush();
    expect(ui.host.querySelector('h3')?.textContent).toBe('Overview');
    expect(ui.host.querySelector('h4')?.textContent).toBe('Details');
    expect(ui.host.querySelector('blockquote strong')?.textContent).toBe('Important');
    expect(ui.host.querySelector('pre code')?.textContent).toBe('<script>alert(1)</script>');
    expect(ui.host.querySelector('script')).toBeNull();
    expect(ui.host.querySelector('ol')?.getAttribute('start')).toBe('3');
    expect([...ui.host.querySelectorAll('ol li')].map(item=>item.textContent)).toEqual(['first item','second item']);
    expect(ui.host.querySelector('ul li')?.textContent).toBe('unordered item');
    expect(ui.host.textContent).toContain('reading.evidence.external');
    expect(ui.host.querySelector('[data-evidence-state="unverified"]')?.textContent).toContain('Unverified text.');
    expect(ui.host.querySelector('.fr-reading-structure')).toBeNull();
    const citation=ui.host.querySelector('td button[data-reading-evidence]')!;expect(citation).toBeTruthy();
    await click(citation);expect(locate).toHaveBeenCalledWith({quote:sourceText,sourceText,kind:'selection',sourceOffset:0});
  });
  it('promotes the first grounded grammar table and retains a second one in the original answer flow',async()=>{
    const table='| Text | POS | Role | Meaning |\n| --- | --- | --- | --- |\n| Cats | noun | subject | 猫 |\n| chase | verb | predicate | 追赶 |\n| mice | noun | object | 老鼠 |';
    const ui=mount(ReadingAnswer,{text:`### First\n${table}\n\nIntervening explanation.\n\n### Second\n${table}`,sourceText:'Cats chase mice.'});await flush();
    expect(ui.host.querySelector('.fr-reading-structure h3')?.textContent).toBe('结构分析');
    const analyses=ui.host.querySelectorAll('.fr-sentence-analysis');expect(analyses).toHaveLength(2);
    expect(ui.host.textContent!.indexOf('Intervening explanation.')).toBeLessThan(ui.host.textContent!.lastIndexOf('Cats'));
    expect(ui.host.querySelectorAll('table')).toHaveLength(0);
  });
  it('accepts the optional locator without Vue prop warnings and forwards citation clicks',async()=>{
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
    const sourceText='Practice helps.'; const sources=buildReadingEvidence(sourceText,'');
    const locate=vi.fn(()=> 'located' as const);
    const ui=mount(ReadingAnswer,{text:`It helps. [[cite:${sources[0].id}|Practice helps.]]`,sourceText,evidenceSources:sources,locateEvidence:locate});
    await flush();
    const evidence=ui.host.querySelector('button[data-reading-evidence]')!;
    expect(evidence).toBeTruthy();
    await click(evidence);
    expect(locate).toHaveBeenCalledOnce();
    expect(locate).toHaveBeenCalledWith({quote:sourceText,sourceText,kind:'selection',sourceOffset:0});
    expect(evidence.getAttribute('data-evidence-state')).toBe('located');
    ui.props.locateEvidence=undefined;await flush();await click(evidence);
    expect(locate).toHaveBeenCalledTimes(1);
    expect(evidence.getAttribute('data-evidence-state')).toBe('unavailable');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('Invalid prop: type check failed for prop "locateEvidence"');
  });
  it('preserves exact text and offsets while showing estimated and boundary word highlights',async()=>{
    const ui=mount(SpeechFollowText,{text:'  Hello, world!',offset:5,progress:null});expect(ui.host.textContent).toBe('  Hello, world!');expect(ui.host.querySelector('.fr-speech-current')).toBeNull();
    ui.props.progress={start:7,end:12,estimated:true};await flush();expect(ui.host.querySelector('.fr-speech-current')?.textContent).toBe('Hello');expect(ui.host.querySelector('.fr-speech-current')?.getAttribute('title')).toContain('估算');
    ui.props.progress={start:14,end:19,estimated:false};await flush();expect(ui.host.querySelector('.fr-speech-current')?.textContent).toBe('world');expect(ui.host.querySelector('.fr-speech-current')?.getAttribute('title')).toContain('词边界');
  });
  it('uses validated citations, updates source state and preserves unavailable quote text',async()=>{
    const locate=vi.fn(()=> 'located');const citation={id:'q',kind:'citation',quote:'Original quote',sourceText:'Original quote',sourceKind:'selection',sourceStart:0};
    const ui=mount(ReadingEvidence,{citation,locateEvidence:locate});expect(ui.host.querySelector('button')?.getAttribute('data-evidence-state')).toBe('ready');
    await click(ui.host.querySelector('button')!);expect(locate).toHaveBeenCalledWith({quote: citation.quote,sourceText:citation.sourceText,kind:'selection',sourceOffset:0});expect(ui.host.querySelector('[role="status"]')?.classList.contains('is-located')).toBe(true);
    ui.props.sourceState='changed';await flush();expect(ui.host.textContent).toContain('reading.evidence.changed');ui.props.sourceState='located';await flush();expect(ui.host.querySelector('[role="status"]')).toBeNull();
    ui.props.locateEvidence=undefined;await flush();await click(ui.host.querySelector('button')!);expect(ui.host.textContent).toContain('unavailable');expect(ui.host.querySelector('button')?.getAttribute('title')).toBe(citation.quote);
  });
  it('renders sentence punctuation and navigation without changing source text',async()=>{
    const annotations=[{text:'We',start:2,end:4,part:describePartOfSpeech('pronoun'),role:'主语',meaning:'People'},{text:'learn',start:5,end:10,part:describePartOfSpeech('verb'),role:'谓语',meaning:'Study'}];
    const ui=mount(SentenceAnalysis,{source:'  We learn, daily.',annotations});
    expect(ui.host.querySelector('.fr-sentence-tokens')?.textContent).toContain(', daily.');
    const buttons=()=>[...ui.host.querySelectorAll('.fr-sentence-tokens button')];
    await click(buttons()[1]);expect(ui.host.querySelector('.fr-sentence-meaning')?.textContent).toBe('Study');
    for(const pressed of ['ArrowLeft','ArrowRight','Home','End'])await key(buttons()[0],pressed);
    expect((await key(buttons()[0],'Enter')).defaultPrevented).toBe(false);await key(ui.host.querySelector('.fr-sentence-tokens')!,'Home');
    ui.props.annotations=[{...annotations[0],part:{...annotations[0].part,label:'unknown'},role:'other'}];await flush();expect(ui.host.querySelector('.fr-sentence-token-meta')?.textContent).toBe('其他');
    ui.props.source='Changed';await flush();ui.props.annotations=[];await flush();expect(ui.host.querySelector('.fr-sentence-detail')).toBeNull();
  });
});

describe('saved explanation',()=>{
  it('opens the collection editor, cancels its draft and forwards a saved note through both real templates',async()=>{
    const entry:VocabularyEntry={id:'saved-art',term:'art',normalizedTerm:'art',identityKey:'en:art',sourceLanguage:'en',kind:'expression',
      translations:{'zh-cn':{text:'艺术',updatedAt:1}},contexts:[],note:'Original',phonetic:'',partOfSpeech:'',createdAt:1,updatedAt:1,lastSeenAt:1,
      encounterCount:1,masteryLevel:0,status:'new',nextReviewAt:1,lastReviewedAt:null,reviewCount:0,lapseCount:0,schemaVersion:1};
    const updated=vi.fn(),study=vi.fn(),remove=vi.fn();const ui=mount(CollectionEntry,{entry,translation:'艺术',playing:false,speechPhase:'idle',busy:false,status:'New',review:'Now',onUpdated:updated,onStudy:study,onRemove:remove});
    const focus=vi.spyOn(win.HTMLElement.prototype,'focus');
    const menu=ui.host.querySelector('details')!;
    const openMenu=async()=>{await click(menu.querySelector('summary')!);};
    await openMenu();
    await click(button(ui.host,'编辑简短解释'));
    const editor=ui.host.querySelector('textarea')!;
    expect(menu.open).toBe(false);expect(focus.mock.contexts).toContain(editor);
    const pageShortcut=vi.fn();ui.host.addEventListener('keydown',pageShortcut);
    await key(editor,'Enter');expect(pageShortcut).not.toHaveBeenCalled();expect(ports.send).not.toHaveBeenCalled();
    await input(editor,'Discarded draft');await click(button(ui.host,'取消'));
    expect(ui.host.querySelector('textarea')).toBeNull();expect(ui.host.querySelector('.entry-note')?.textContent).toBe('Original');expect(ports.send).not.toHaveBeenCalled();
    await openMenu();
    await click(button(ui.host,'编辑简短解释'));expect((ui.host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Original');
    const saved={...entry,note:'A saved explanation',updatedAt:2};ports.send.mockResolvedValueOnce({success:true,data:saved});
    await input(ui.host.querySelector('textarea')!,'A saved explanation');ui.host.querySelector('form')!.dispatchEvent(new win.Event('submit',{cancelable:true,bubbles:true}));await flush();
    expect(ports.send).toHaveBeenCalledWith({type:'fluentReadVocabularyBook',action:'updateNote',entryId:entry.id,note:saved.note});
    expect(updated).toHaveBeenCalledOnce();expect(updated).toHaveBeenCalledWith(saved);expect(ui.host.querySelector('textarea')).toBeNull();
    ui.props.entry=saved;await flush();expect(ui.host.querySelector('.entry-note')?.textContent).toBe(saved.note);
    await click(ui.host.querySelector('.entry-study')!);expect(study).toHaveBeenCalledOnce();
    await openMenu();
    await click(button(ui.host,'删除'));expect(remove).toHaveBeenCalledOnce();expect(ports.send).toHaveBeenCalledOnce();
  });

  it.each(['success','error'] as const)('keeps a switched entry independent of the previous %s save',async outcome=>{
    const gate=deferred<any>(),updated=vi.fn();ports.send.mockReturnValueOnce(gate.promise);
    const ui=mount(SavedExplanation,{entry:{id:'a',note:'First'},onUpdated:updated});
    await click(button(ui.host,'编辑解释'));await input(ui.host.querySelector('textarea')!,'First draft');
    ui.host.querySelector('form')!.dispatchEvent(new win.Event('submit',{cancelable:true}));await flush();
    ui.props.entry={id:'b',note:'Second'};await flush();
    expect(ui.host.textContent).toContain('Second');expect(ui.host.querySelector('textarea')).toBeNull();
    ui.props.entry={id:'a'};await flush();await click(button(ui.host,'添加简短解释'));await input(ui.host.querySelector('textarea')!,'A new draft');
    if(outcome==='success')gate.resolve({success:true,data:{id:'a',note:'First draft'}});else gate.reject(new Error('Old failure'));
    await flush();expect(updated).not.toHaveBeenCalled();expect(ui.host.querySelector('[role="alert"]')).toBeNull();
    expect((ui.host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('A new draft');expect(button(ui.host,'保存解释').hasAttribute('disabled')).toBe(false);
  });

  it('edits, cancels, saves and clears original notes without changing other entry data',async()=>{
    const updated=vi.fn(),cancel=vi.fn();const entry={id:'a',note:'Original'};const ui=mount(SavedExplanation,{entry,onUpdated:updated,onCancel:cancel});
    await click(button(ui.host,'编辑解释'));await input(ui.host.querySelector('textarea')!,'Revised');await click(button(ui.host,'取消'));expect(cancel).toHaveBeenCalledOnce();
    await click(button(ui.host,'编辑解释'));expect((ui.host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Original');
    ports.send.mockResolvedValue({success:true,data:{id:'a',note:''}});await input(ui.host.querySelector('textarea')!,'');ui.host.querySelector('form')!.dispatchEvent(new win.Event('submit',{cancelable:true,bubbles:true}));await flush();
    expect(ports.send).toHaveBeenCalledWith(expect.objectContaining({action:'updateNote',entryId:'a',note:''}));expect(updated).toHaveBeenCalledWith({id:'a',note:''});
  });
  it.each(['error','non-error','negative','unmount'] as const)('retains drafts and respects the %s save outcome',async kind=>{
    const gate=deferred<any>(),updated=vi.fn();ports.send.mockReturnValue(gate.promise);
    const ui=mount(SavedExplanation,{entry:{id:'a'},initialEditing:true,onUpdated:updated});await input(ui.host.querySelector('textarea')!,'Keep me');
    const form=ui.host.querySelector('form')!;form.dispatchEvent(new win.Event('submit',{cancelable:true}));form.dispatchEvent(new win.Event('submit',{cancelable:true}));await flush();expect(ports.send).toHaveBeenCalledOnce();
    if(kind==='unmount'){ui.unmount();gate.resolve({success:true,data:{id:'a'}});}else if(kind==='negative')gate.resolve({success:false,error:{message:'Unable to save'}});else gate.reject(kind==='error'?new Error('Unable to save'):'unknown');
    await flush();expect(updated).not.toHaveBeenCalled();if(kind!=='unmount'){expect(ui.host.querySelector('[role="alert"]')).toBeTruthy();expect((ui.host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Keep me');}
  });
});

it('keeps sentence detail visible inside the result viewport and preserves already visible content',async()=>{
  const annotations=[{text:'We',start:0,end:2,part:describePartOfSpeech('pronoun'),role:'主语',meaning:'People'}];
  const ui=mount(SentenceAnalysis,{source:'We',annotations},'fr-reading-result');ui.host.scrollTop=0;ui.host.getBoundingClientRect=()=>rect(0,0,200,100);
  const detail=ui.host.querySelector('.fr-sentence-detail')!;detail.getBoundingClientRect=()=>rect(0,80,100,80);
  await click(ui.host.querySelector('button')!);expect(ui.host.scrollTop).toBe(68);
  detail.getBoundingClientRect=()=>rect(0,20,100,50);await click(ui.host.querySelector('button')!);expect(ui.host.scrollTop).toBe(68);
});

it('positions the real writing popover with opacity:0, emits @positioned, coalesces observations and attaches observers only while active',async()=>{
  const anchor=doc.createElement('button');doc.querySelector('main')!.append(anchor);anchor.getBoundingClientRect=()=>rect(100,300,80,32);
  const onPositioned=vi.fn();
  // Starts inactive -> zero ResizeObserver or MutationObserver attached
  const ui=mount(WritingPopover,{active:false,anchor,onPositioned});
  await flush();
  expect(ResizePort.all).toHaveLength(0);
  expect(MutationPort.all).toHaveLength(0);

  // Activate -> opacity starts 0 (not visibility:hidden), emits @positioned once placed
  ui.props.active=true;await flush();
  const popover=ui.host.querySelector('.writing-popover') as HTMLElement;popover.getBoundingClientRect=()=>rect(0,0,200,100);
  expect(popover.style.opacity).toBe('0');
  expect(popover.getAttribute('style')).not.toContain('100vw');
  expect(popover.getAttribute('style')).not.toContain('visibility');
  expect(onPositioned).not.toHaveBeenCalled();

  flushFrames();await flush();
  expect(popover.style.top).toBe('192px');
  expect(popover.style.opacity).toBe('1');
  expect(onPositioned).toHaveBeenCalledOnce();
  // Never observes document.body with MutationObserver!
  expect(MutationPort.all.every(obs=>obs.observe.mock.calls.every(([target])=>target!==doc.body))).toBe(true);

  ResizePort.all[0].callback([],{} as ResizeObserver);ResizePort.all[0].callback([],{} as ResizeObserver);expect(frames.size).toBe(1);flushFrames();
  ui.props.active=false;await flush();flushFrames();await flush();
  expect(ResizePort.all.every(observer=>observer.disconnect.mock.calls.length>0)).toBe(true);
  expect(MutationPort.all.every(observer=>observer.disconnect.mock.calls.length>0)).toBe(true);

  ui.props.active=true;await flush();ui.unmount();await flush();
  expect(frames.size).toBe(0);
  expect(ResizePort.all.every(observer=>observer.disconnect.mock.calls.length>0)).toBe(true);
});

it('resets initially editable explanation drafts for each entry without losing a current pending save',async()=>{
  const gate=deferred<any>();ports.send.mockReturnValue(gate.promise);
  const ui=mount(SavedExplanation,{entry:{id:'a',note:'Initial'},initialEditing:true});
  expect((ui.host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Initial');
  ui.props.entry={id:'b'};await flush();expect((ui.host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('');
  ui.props.entry={id:'c',note:'Third'};await flush();expect((ui.host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Third');
  ui.host.querySelector('form')!.dispatchEvent(new win.Event('submit',{cancelable:true}));await flush();
  ui.unmount();gate.reject(new Error('Unmounted'));await flush();
});

it('flips dynamically between above and below on scroll and uses native Top-Layer popover when supported',async()=>{
  const showPopover=vi.fn();const hidePopover=vi.fn();
  const anchor=doc.createElement('button');doc.querySelector('main')!.append(anchor);
  let anchorTop=300;
  anchor.getBoundingClientRect=()=>rect(100,anchorTop,80,32);

  const ui=mount(WritingPopover,{active:true,anchor,width:400});
  const popover=ui.host.querySelector('.writing-popover') as HTMLElement;
  popover.getBoundingClientRect=()=>rect(0,0,200,100);
  Object.assign(popover,{showPopover,hidePopover});
  await flush();flushFrames();await flush();
  // Initially placed above anchor (300 - 100 - 8 = 192)
  expect(popover.style.top).toBe('192px');

  // Scroll moves anchor near top -> dynamically flips to below (40 + 32 + 8 = 80)
  anchorTop=40;
  doc.querySelector('main')!.dispatchEvent(new win.Event('scroll',{bubbles:true}));
  expect(frames.size).toBe(1);flushFrames();await flush();
  expect(popover.style.top).toBe('80px');

  // Scroll inside writing assistant host is ignored
  const writing=doc.createElement('div');writing.id='fluent-read-writing-assistant';doc.body.append(writing);
  writing.dispatchEvent(new win.Event('scroll',{bubbles:true}));
  expect(frames.size).toBe(0);

  // Scroll moves anchor near bottom -> dynamically flips back to above (740 - 100 - 8 = 632)
  anchorTop=740;
  win.dispatchEvent(new win.Event('resize'));
  expect(frames.size).toBe(1);flushFrames();await flush();
  expect(popover.style.top).toBe('632px');

  // Deactivating calls hidePopover and reactivating skips showPopover if already open, else calls showPopover
  expect(showPopover).toHaveBeenCalledOnce();
  ui.props.active=false;await flush();
  expect(hidePopover).toHaveBeenCalledOnce();
  ui.props.active=true;await flush();
  expect(showPopover).toHaveBeenCalledTimes(2);
  (popover as any).matches=()=>true;
  ui.props.anchor=anchor;ui.props.width=420;await flush();
  expect(showPopover).toHaveBeenCalledTimes(2);

  // When neither above nor below fits (tight viewport), picks side with more clearance; zero box falls back to popoverWidth
  const tight=new win.EventTarget();Object.assign(tight,{offsetLeft:0,offsetTop:0,width:400,height:140});
  Object.defineProperty(win,'visualViewport',{configurable:true,value:tight});
  anchorTop=60;
  popover.getBoundingClientRect=()=>rect(0,0,0,0);
  win.dispatchEvent(new win.Event('resize'));flushFrames();await flush();
  popover.getBoundingClientRect=()=>rect(0,0,200,120);
  win.dispatchEvent(new win.Event('resize'));flushFrames();await flush();
  expect(popover.style.opacity).toBe('1');

  // Also verify native Top-Layer attribute binding when HTMLElement.prototype exposes showPopover/hidePopover
  const protoShow=vi.fn(),protoHide=vi.fn();
  Object.defineProperty(win.HTMLElement.prototype,'showPopover',{configurable:true,value:protoShow});
  Object.defineProperty(win.HTMLElement.prototype,'hidePopover',{configurable:true,value:protoHide});
  const topLayerUi=mount(WritingPopover,{active:true,anchor});
  await flush();
  expect(topLayerUi.host.querySelector('.writing-popover')?.getAttribute('popover')).toBe('manual');
  expect(protoShow).toHaveBeenCalledOnce();
  topLayerUi.unmount();await flush();
  expect(protoHide).toHaveBeenCalledOnce();
  Reflect.deleteProperty(win.HTMLElement.prototype,'showPopover');
  Reflect.deleteProperty(win.HTMLElement.prototype,'hidePopover');
});

it('clamps popovers to the visual viewport without 100vw and centers safely when anchor is missing',async()=>{
  const viewport=new win.EventTarget();Object.assign(viewport,{offsetLeft:20,offsetTop:30,width:300,height:200});Object.defineProperty(win,'visualViewport',{configurable:true,value:viewport});
  const onPositioned=vi.fn();
  const ui=mount(WritingPopover,{active:true,onPositioned});
  const popover=ui.host.querySelector('.writing-popover') as HTMLElement;popover.getBoundingClientRect=()=>rect(0,0,200,120);
  await flush();flushFrames();await flush();
  // Missing anchor falls back to centered viewport coordinates and emits @positioned (never stuck at opacity:0!)
  expect(popover.style.opacity).toBe('1');
  expect(popover.style.left).toBe('70px');
  expect(popover.style.top).toBe('57px');
  expect(onPositioned).toHaveBeenCalledOnce();

  const anchor=doc.createElement('button');doc.body.append(anchor);anchor.getBoundingClientRect=()=>rect(400,50,20,20);
  popover.getBoundingClientRect=()=>rect(0,0,200,200);
  ui.props.anchor=anchor;await flush();flushFrames();await flush();
  expect(popover.style.top).toBe('42px');expect(popover.style.left).toBe('108px');
  expect(popover.style.width).toBe('276px');
  viewport.dispatchEvent(new win.Event('resize'));viewport.dispatchEvent(new win.Event('scroll'));expect(frames.size).toBe(1);flushFrames();
  const immediate=mount(WritingPopover,{active:true,anchor});immediate.unmount();await flush();
});

it('keeps WritingPanel generation running across temporary collapse (active=false) while stopping on explicit close button',async()=>{
  const anchor=doc.createElement('button');doc.body.append(anchor);
  const close=vi.fn(),busyChange=vi.fn();

  const ui=mount(WritingPanel,{
    active:true,
    anchor,
    sessionKey:91,
    initialDraft:'Draft for background generation',
    onClose:close,
    onBusyChange:busyChange,
  });
  await flush();
  await click(ui.host.querySelector('[data-chip-id="polish"]')!);
  expect(ports.streams).toHaveLength(1);
  expect(busyChange).toHaveBeenCalledWith(true);

  // Temporarily collapse panel (e.g. clicking outside) -> must NOT disconnect in-flight stream
  ui.props.active=false;await flush();
  expect(ports.streams[0].disconnected).toBe(false);

  // Stream emits progress while collapsed (rAF throttled) -> reopening immediately flushes latest bufferedPending
  sendStreamProgress(0,'Background streaming chunk...');
  ui.props.active=true;await flush();
  expect(ui.host.querySelector('.writing-preview')?.textContent).toContain('Background streaming chunk...');

  // Collapse again and let stream finish in background -> reopening shows final completed result
  ui.props.active=false;await flush();
  sendStreamResult(0,{success:true,text:'Completed while collapsed',service:'openai',model:'gpt-5'});
  await flush();
  expect(busyChange).toHaveBeenCalledWith(false);
  ui.props.active=true;await flush();
  expect(ui.host.querySelector('.writing-preview')?.textContent).toContain('Completed while collapsed');

  // Start a second stream and click explicit header Close (×) button -> MUST disconnect stream & emit close
  await click(ui.host.querySelector('[data-chip-id="shorten"]')!);
  expect(ports.streams).toHaveLength(2);
  await click(ui.host.querySelector('[aria-label="inputWriting.writing.close"]')!);
  expect(ports.streams[1].disconnected).toBe(true);
  expect(close).toHaveBeenCalledOnce();
  ui.unmount();
});

describe('writing UI composables edge coverage', () => {
  const makeKey = (key: string, shiftKey = false) =>
    Object.assign(new win.Event('keydown', {bubbles: true, cancelable: true}), {key, shiftKey}) as unknown as KeyboardEvent;

  it('covers useWritingMenuNav blur, focus restore, openHeaderMenu, toggleInsertOptions and keyboard navigation', async () => {
    const langWrapEl = doc.createElement('div');
    const langTriggerEl = doc.createElement('button');
    const moreWrapEl = doc.createElement('div');
    const moreTriggerEl = doc.createElement('button');
    const insertWrapEl = doc.createElement('div');
    const insertToggleEl = doc.createElement('button');
    const langWrap = shallowRef<HTMLElement | undefined>(langWrapEl);
    const langTrigger = shallowRef<HTMLButtonElement | undefined>(langTriggerEl);
    const moreWrap = shallowRef<HTMLElement | undefined>(moreWrapEl);
    const moreTrigger = shallowRef<HTMLButtonElement | undefined>(moreTriggerEl);
    const insertWrap = shallowRef<HTMLElement | undefined>(insertWrapEl);
    const insertToggleBtn = shallowRef<HTMLButtonElement | undefined>(insertToggleEl);
    const item1 = doc.createElement('button');
    item1.setAttribute('role', 'menuitem');
    const item2 = doc.createElement('button');
    item2.setAttribute('role', 'menuitem');
    moreWrapEl.append(item1, item2);
    doc.body.append(langWrapEl, langTriggerEl, moreWrapEl, moreTriggerEl, insertWrapEl, insertToggleEl);

    const nav = useWritingMenuNav({langWrap, langTrigger, moreWrap, moreTrigger, insertWrap, insertToggleBtn});

    const langFocus = vi.spyOn(langTriggerEl, 'focus');
    nav.languagePickerOpen.value = true;
    nav.closeLanguagePicker(false);
    expect(nav.languagePickerOpen.value).toBe(false);
    expect(langFocus).not.toHaveBeenCalled();

    const langChild = doc.createElement('span');
    langWrapEl.append(langChild);
    nav.languagePickerOpen.value = true;
    nav.closeLangOnBlur({relatedTarget: langChild} as unknown as FocusEvent);
    expect(nav.languagePickerOpen.value).toBe(true);
    nav.closeLangOnBlur({relatedTarget: doc.body} as unknown as FocusEvent);
    expect(nav.languagePickerOpen.value).toBe(false);

    nav.headerMenuOpen.value = true;
    await nav.toggleHeaderMenu();
    expect(nav.headerMenuOpen.value).toBe(false);

    const item1Focus = vi.spyOn(item1, 'focus');
    nav.openHeaderMenu();
    await nextTick();
    expect(nav.headerMenuOpen.value).toBe(true);
    expect(item1Focus).toHaveBeenCalled();

    nav.closeMoreOnBlur({relatedTarget: item1} as unknown as FocusEvent);
    expect(nav.headerMenuOpen.value).toBe(true);
    nav.closeMoreOnBlur({relatedTarget: doc.body} as unknown as FocusEvent);
    expect(nav.headerMenuOpen.value).toBe(false);

    moreWrap.value = undefined;
    nav.handleHeaderMenuKeydown(makeKey('ArrowDown'));
    moreWrap.value = insertWrapEl;
    nav.handleHeaderMenuKeydown(makeKey('ArrowUp'));

    const freshMore = doc.createElement('div');
    freshMore.append(item1, item2);
    doc.body.append(freshMore);
    moreWrap.value = freshMore;
    item1.focus();
    nav.handleHeaderMenuKeydown(makeKey('ArrowDown'));
    nav.handleHeaderMenuKeydown(makeKey('Escape'));
    expect(nav.headerMenuOpen.value).toBe(false);
    nav.handleInsertKeydown(makeKey('ArrowDown'));
    nav.handleInsertKeydown(makeKey('Escape'));

    const insertChild = doc.createElement('span');
    insertWrapEl.append(insertChild);
    await nav.toggleInsertOptions(true);
    expect(nav.insertOptionsOpen.value).toBe(true);
    await nav.toggleInsertOptions();
    expect(nav.insertOptionsOpen.value).toBe(false);
    nav.insertOptionsOpen.value = true;
    nav.closeInsertOnBlur({relatedTarget: insertChild} as unknown as FocusEvent);
    expect(nav.insertOptionsOpen.value).toBe(true);
    nav.closeInsertOnBlur({relatedTarget: doc.body} as unknown as FocusEvent);
    expect(nav.insertOptionsOpen.value).toBe(false);
  });

  it('covers useWritingCopy fallbackExecCopy throw, missing execCommand, races and auto-clear timer', async () => {
    vi.useFakeTimers();

    const appendSpy = vi.spyOn(doc.body, 'appendChild').mockImplementationOnce(() => {throw new Error('dom blocked');});
    expect(fallbackExecCopy('hello')).toBe(false);
    appendSpy.mockRestore();

    const result = ref('Hello **world**');
    const canUseBilingual = ref(true);
    const notice = ref('');
    const noticeRetryable = ref(false);
    const error = ref('');
    const errorCode = ref<WritingErrorCode | null>(null);
    const applyFailed = ref(false);
    const lastFailedBilingual = ref(false);
    let current = true;

    const copyApi = useWritingCopy({
      result,
      canUseBilingual,
      referenceText: () => 'Ref',
      plainTextOutput: () => true,
      notice,
      noticeRetryable,
      error,
      errorCode,
      applyFailed,
      lastFailedBilingual,
      t: (k) => k,
      capturePanelAction: () => () => current,
      closeInsertOptions: vi.fn(),
    });

    expect(copyApi.replyText(false)).toBe('Hello world');

    result.value = '   ';
    await copyApi.copy();
    expect(copyApi.copied.value).toBe(false);

    result.value = 'Copied text';
    vi.stubGlobal('navigator', {});
    Object.defineProperty(doc, 'execCommand', {configurable: true, value: () => true});
    await copyApi.copy();
    expect(copyApi.copied.value).toBe(true);
    expect(notice.value).toBe('inputWriting.writing.copied');

    notice.value = 'other notice';
    vi.advanceTimersByTime(1500);
    expect(copyApi.copied.value).toBe(false);
    expect(notice.value).toBe('other notice');

    await copyApi.copy();
    vi.advanceTimersByTime(1500);
    expect(copyApi.copied.value).toBe(false);
    expect(notice.value).toBe('');

    vi.stubGlobal('navigator', {});
    Object.defineProperty(doc, 'execCommand', {configurable: true, value: () => false});
    await copyApi.copy();
    expect(error.value).toBe('inputWriting.input.tooltipCopyFailed');
    expect(errorCode.value).toBe('unknown');

    Object.defineProperty(doc, 'execCommand', {configurable: true, value: undefined});
    expect(fallbackExecCopy('no exec')).toBe(false);

    let resolveWrite!: () => void;
    vi.stubGlobal('navigator', {clipboard: {writeText: () => new Promise<void>((r) => {resolveWrite = r;})}});
    const pending = copyApi.copy();
    current = false;
    resolveWrite();
    await pending;
    expect(copyApi.copied.value).toBe(false);
    vi.useRealTimers();
  });

  it('covers useWritingPanelKeyboard focus fallback, Escape picker, and Tab wrapping', () => {
    const panelEl = doc.createElement('div');
    const panel = shallowRef<HTMLElement | undefined>(panelEl);
    const instructionInput = shallowRef<HTMLTextAreaElement | undefined>(undefined);
    const setupPrimaryBtn = shallowRef<HTMLButtonElement | undefined>(undefined);
    const moreTrigger = shallowRef<HTMLButtonElement | undefined>(undefined);
    const insertToggleBtn = shallowRef<HTMLButtonElement | undefined>(undefined);
    const languagePickerOpen = ref(false);
    const closeLanguagePicker = vi.fn();
    doc.body.append(panelEl);

    const kb = useWritingPanelKeyboard({
      panel,
      instructionInput,
      setupPrimaryBtn,
      moreTrigger,
      insertToggleBtn,
      isDisposed: () => false,
      isActive: () => true,
      showSetupCard: ref(false),
      languagePickerOpen,
      headerMenuOpen: ref(false),
      insertOptionsOpen: ref(false),
      contextOpen: ref(false),
      editing: ref(false),
      busy: ref(false),
      hasDraft: ref(false),
      result: ref(''),
      instruction: ref(''),
      hasApplyDraft: () => false,
      closeLanguagePicker,
      submitComposer: vi.fn(),
      applyPrimary: vi.fn(),
      copyPrimary: vi.fn(),
      stop: vi.fn(),
      closePanel: vi.fn(),
    });

    const panelFocus = vi.spyOn(panelEl, 'focus');
    kb.focusInitialTarget();
    expect(panelFocus).toHaveBeenCalledTimes(1);

    languagePickerOpen.value = true;
    kb.handlePanelKeydown(makeKey('Escape'));
    expect(closeLanguagePicker).toHaveBeenCalledWith(true);
    languagePickerOpen.value = false;

    kb.handlePanelKeydown(makeKey('Tab'));
    expect(panelFocus).toHaveBeenCalledTimes(2);

    const b1 = doc.createElement('button');
    const b2 = doc.createElement('button');
    const r = rect(0, 0, 10, 10);
    Object.defineProperty(b1, 'offsetParent', {configurable: true, value: null});
    Object.defineProperty(b2, 'offsetParent', {configurable: true, value: null});
    b1.getClientRects = () => [r] as unknown as DOMRectList;
    b2.getClientRects = () => [] as unknown as DOMRectList;
    panelEl.append(b1, b2);
    instructionInput.value = b2 as unknown as HTMLTextAreaElement;

    const b1Focus = vi.spyOn(b1, 'focus');
    const b2Focus = vi.spyOn(b2, 'focus');
    Object.defineProperty(doc, 'activeElement', {configurable: true, value: null});
    kb.handlePanelKeydown(makeKey('Tab'));
    expect(b1Focus).toHaveBeenCalled();

    Object.defineProperty(doc, 'activeElement', {configurable: true, value: b1});
    kb.handlePanelKeydown(makeKey('Tab', true));
    expect(b2Focus).toHaveBeenCalled();

    Object.defineProperty(doc, 'activeElement', {configurable: true, value: b2});
    const shiftTab = makeKey('Tab', true);
    kb.handlePanelKeydown(shiftTab);
    expect(shiftTab.defaultPrevented).toBe(false);

    Object.defineProperty(doc, 'activeElement', {configurable: true, value: b1});
    const tab = makeKey('Tab');
    kb.handlePanelKeydown(tab);
    expect(tab.defaultPrevented).toBe(false);
  });

  it('covers useWritingVersions empty summary, label formatting and deduplication fields', () => {
    const result = ref('');
    const resultService = ref('');
    const resultModel = ref('');
    const resultLanguage = ref('');
    const requestedLanguage = ref('en');
    const api = useWritingVersions({
      result,
      resultService,
      resultModel,
      resultLanguage,
      requestedLanguage,
      onSwitchResetFeedback: vi.fn(),
    });

    expect(api.versionSummary.value).toBe('');
    api.saveVersion('Draft', 'openai', 'gpt-4o-mini', '', false);
    expect(api.versionSummary.value).toBe('1/1');
    api.saveVersion('Draft', 'openai', 'gpt-4o-mini', '', false);
    expect(api.versions.value).toHaveLength(1);
    api.saveVersion('Draft', 'claude', 'gpt-4o-mini', '', false);
    expect(api.versions.value).toHaveLength(2);
    api.saveVersion('Draft', 'claude', 'sonnet', '', false);
    expect(api.versions.value).toHaveLength(3);
    requestedLanguage.value = 'zh-CN';
    api.saveVersion('Draft', 'claude', 'sonnet', '', false);
    expect(api.versions.value).toHaveLength(4);
    api.saveVersion('Draft', 'claude', 'sonnet', 'Partial', true);
    expect(api.versions.value).toHaveLength(5);
    expect(api.versionSummary.value).toBe('5/5 · Partial');
    api.saveVersion('Draft 2', 'claude', 'sonnet', 'Final', false);
    expect(api.versions.value).toHaveLength(5);
  });
});
