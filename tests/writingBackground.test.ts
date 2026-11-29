import {afterEach, describe, expect, it, vi} from 'vitest';
import {createWritingHandler, type WritingSender} from '@/src/features/writing-assistant/background';
import type {WritingProgress, WritingRequest, WritingResponse} from '@/src/features/writing-assistant/types';
const request: WritingRequest = {type: 'fluentReadWriting', action: 'run', requestId: 'write-1', intent: 'draft', instruction: 'Write', draft: '', context: '', language: 'en', tone: 'auto'};
function event<T extends (...args: any[]) => void>() { const listeners = new Set<T>(); return {addListener: (fn: T) => listeners.add(fn), removeListener: (fn: T) => listeners.delete(fn), fire: (...args: Parameters<T>) => [...listeners].forEach(fn => fn(...args)), listeners}; }
function port(sender: WritingSender | undefined = {id: 'ext', url: 'https://github.com/a', tab: {id: 1}, documentId: 'doc'}) {
  return {name: 'fluentReadWritingStream', sender, onMessage: event<(message: unknown) => void>(), onDisconnect: event<() => void>(), postMessage: vi.fn()};
}
const success: WritingResponse = {success: true, text: 'Draft', service: 'openai', model: 'writer'};
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
function setup(overrides = {}) {
  const run = vi.fn(async (_r: WritingRequest, _s: AbortSignal, progress: (value: WritingProgress) => void, _sender?: WritingSender, _onActivity?: () => void) => { progress({kind: 'text', text: 'D'}); return success; });
  const deps = {extensionId: 'ext', optionsUrl: 'chrome-extension://ext/options.html', ready: Promise.resolve(), eligibility: vi.fn((): string | undefined => undefined), run, ...overrides};
  return {deps, handler: createWritingHandler(deps)};
}
afterEach(() => vi.useRealTimers());
describe('Writing request leases', () => {
  it('同步重入取消不能把最初的普通取消改写成配置恢复信号', async () => {
    let handler!: ReturnType<typeof createWritingHandler>;
    const deps = {extensionId:'ext',optionsUrl:'chrome-extension://ext/options.html',ready:Promise.resolve(),eligibility:()=>undefined,
      run: (_r: WritingRequest, signal:AbortSignal) => {signal.addEventListener('abort',()=>handler.cancelAll(undefined,()=>true));return new Promise<WritingResponse>(()=>{});}};
    handler=createWritingHandler(deps);const p=port();handler.connect(p);p.onMessage.fire({...request,intent:'translate'});await flush();
    handler.cancelAll();expect(p.postMessage).toHaveBeenCalledOnce();expect(p.postMessage.mock.calls[0][0].response).not.toHaveProperty('reason');
  });
  it.each(['disconnect','timeout'] as const)('%s 同步重入配置变更不会发送错误恢复信号', async mode => {
    if(mode==='timeout')vi.useFakeTimers();
    let handler!: ReturnType<typeof createWritingHandler>;
    const deps = {extensionId:'ext',optionsUrl:'chrome-extension://ext/options.html',ready:Promise.resolve(),eligibility:()=>undefined,
      run: (_r: WritingRequest, signal:AbortSignal) => {signal.addEventListener('abort',()=>handler.cancelAll(undefined,()=>true));return new Promise<WritingResponse>(()=>{});}};
    handler=createWritingHandler(deps);const p=port();handler.connect(p);p.onMessage.fire({...request,intent:'translate'});
    if(mode==='timeout') {await vi.advanceTimersByTimeAsync(0);await vi.advanceTimersByTimeAsync(35000);expect(p.postMessage).toHaveBeenCalledOnce();expect(p.postMessage.mock.calls[0][0].response).not.toHaveProperty('reason');expect(p.postMessage.mock.calls[0][0].response.errorCode).toBe('timeout');}
    else {await flush();p.onDisconnect.fire();expect(p.postMessage).not.toHaveBeenCalled();}
  });
  it('取消触发端口断开时不发送迟到回执', async () => {
    const p=port();let handler!: ReturnType<typeof createWritingHandler>;
    const deps={extensionId:'ext',optionsUrl:'chrome-extension://ext/options.html',ready:Promise.resolve(),eligibility:()=>undefined,
      run:(_r:WritingRequest,signal:AbortSignal)=>{signal.addEventListener('abort',()=>p.onDisconnect.fire());return new Promise<WritingResponse>(()=>{});}};
    handler=createWritingHandler(deps);handler.connect(p);p.onMessage.fire({...request,intent:'translate'});await flush();
    handler.cancelAll(undefined,()=>true);expect(p.postMessage).not.toHaveBeenCalled();
  });
  it('恢复资格检查失败时只返回普通取消', async () => {
    const {handler,deps}=setup();deps.run.mockImplementation(()=>new Promise(()=>{}));const p=port();handler.connect(p);p.onMessage.fire({...request,intent:'translate'});await flush();
    handler.cancelAll(undefined,()=>{throw Error('private fixture');});
    expect(p.postMessage.mock.calls[0][0].response).not.toHaveProperty('reason');expect(JSON.stringify(p.postMessage.mock.calls)).not.toContain('private fixture');
  });
  it('旧取消同步创建的新请求不被旧批次取消', async () => {
    const first=port(), next=port({id:'ext',url:'https://github.com/b',tab:{id:2}});let handler!: ReturnType<typeof createWritingHandler>;
    const deps={extensionId:'ext',optionsUrl:'chrome-extension://ext/options.html',ready:Promise.resolve(),eligibility:()=>undefined,
      run:(_r:WritingRequest,signal:AbortSignal)=>{signal.addEventListener('abort',()=>{handler.connect(next);next.onMessage.fire({...request,requestId:'new'});},{once:true});return new Promise<WritingResponse>(()=>{});}};
    handler=createWritingHandler(deps);handler.connect(first);first.onMessage.fire({...request,intent:'translate'});await flush();
    handler.cancelAll();expect(first.postMessage).toHaveBeenCalledOnce();expect(next.postMessage).not.toHaveBeenCalled();next.onDisconnect.fire();
  });
  it('按冻结的请求选择取消，其他页面继续，随后仍可全部取消', async () => {
    const {handler, deps} = setup(); deps.run.mockImplementation(() => new Promise(() => {}));
    const first = port({id:'ext',url:'https://github.com/a',tab:{id:1}}), second = port({id:'ext',url:'https://github.com/b',tab:{id:2}});
    handler.connect(first);handler.connect(second);first.onMessage.fire({...request,intent:'translate',requestId:'translation'});second.onMessage.fire({...request,intent:'reply',requestId:'reply'});
    await flush();handler.cancelAll(value => value.intent !== 'translate');
    expect(first.postMessage).not.toHaveBeenCalled();expect(second.postMessage.mock.calls[0][0].response.cancelled).toBe(true);
    handler.cancelAll();expect(first.postMessage.mock.calls[0][0].response.cancelled).toBe(true);
  });
  it('scopes same-document replacement by purpose so reference translation never cancels main draft generation', async () => {
    const {handler, deps} = setup();
    deps.run.mockImplementation(() => new Promise(() => {}));
    const mainPort = port();
    const refPort = port();
    const refPort2 = port();
    handler.connect(mainPort);
    mainPort.onMessage.fire({...request, requestId: 'main-1', purpose: 'main'});
    handler.connect(refPort);
    refPort.onMessage.fire({...request, requestId: 'ref-1', purpose: 'reference', intent: 'translate', draft: 'Hello'});
    // Reference must NOT cancel main!
    expect(mainPort.postMessage).not.toHaveBeenCalled();
    expect(refPort.postMessage).not.toHaveBeenCalled();
    // Second reference replaces only the first reference, still leaves main untouched!
    handler.connect(refPort2);
    refPort2.onMessage.fire({...request, requestId: 'ref-2', purpose: 'reference', intent: 'translate', draft: 'World'});
    expect(refPort.postMessage.mock.calls[0][0].response.cancelled).toBe(true);
    expect(mainPort.postMessage).not.toHaveBeenCalled();
    handler.cancelAll();
  });
  it('streams a single request and cleans both listeners after completion', async () => {
    const {handler, deps} = setup(); const p = port(); handler.connect(p); p.onMessage.fire(request); p.onMessage.fire(request); await flush();
    expect(deps.run).toHaveBeenCalledOnce(); expect((deps.run.mock.calls[0] as unknown[])[3]).toBe(p.sender); expect(p.postMessage).toHaveBeenCalledWith({type: 'result', requestId: 'write-1', response: success}); expect(p.onMessage.listeners.size).toBe(0); expect(p.onDisconnect.listeners.size).toBe(0);
    expect(deps.run.mock.calls[0][0]).toEqual({...request, length: 'auto'});
  });
  it('allows only own content documents and the exact options page', async () => {
    for (const sender of [{id: 'other', url: 'https://github.com', tab: {id: 1}}, {id: 'ext', url: 'chrome-extension://ext/options.html.evil'}, {id: 'ext', url: 'file:///tmp/a', tab: {id: 1}}, {id: 'ext', url: 'https://example.com'}, {id: 'ext', tab: {id: -1}}, {id: 'ext', tab: {id: 1}}, {}]) {
      const {handler, deps} = setup(); const p = port(sender); handler.connect(p); p.onMessage.fire(request); await flush(); expect(deps.run).not.toHaveBeenCalled(); expect(p.postMessage.mock.calls[0][0].response).toMatchObject({success: false, errorCode: 'invalid-request'});
    }
    const {handler, deps} = setup(); const p = port({id: 'ext', url: 'chrome-extension://ext/options.html#settings-writing'}); handler.connect(p); p.onMessage.fire(request); await flush(); expect(deps.run).toHaveBeenCalledOnce();
    const noSender = port(); Reflect.deleteProperty(noSender, 'sender'); handler.connect(noSender); noSender.onMessage.fire(null); expect(noSender.postMessage).toHaveBeenCalled();
    const other = port(); other.name = 'unrelated'; handler.connect(other); expect(other.onMessage.listeners.size).toBe(0);
  });
  it('rejects malformed payloads and a disabled site without model calls', async () => {
    const {handler, deps} = setup(); const p = port(); handler.connect(p); p.onMessage.fire({...request, token: 'evil'}); expect(deps.run).not.toHaveBeenCalled();
    deps.eligibility.mockReturnValue('blocked'); const blocked = port(); handler.connect(blocked); blocked.onMessage.fire(request); await flush(); expect(blocked.postMessage.mock.calls.at(-1)![0].response).toMatchObject({error: 'blocked', errorCode: 'unavailable'});
  });
  it('cancels before readiness, on disconnect and tab closure even if work ignores abort', async () => {
    let ready!: () => void; const {handler, deps} = setup({ready: new Promise(resolve => { ready = () => resolve(undefined); })});
    const p = port(); handler.connect(p); p.onMessage.fire(request); p.onDisconnect.fire(); ready(); await flush(); expect(deps.run).not.toHaveBeenCalled(); expect(p.postMessage).not.toHaveBeenCalled();
    let finish!: (value: WritingResponse) => void; let publish!: (value: WritingProgress) => void;
    deps.run.mockImplementation(async (_r, _s, progress) => { publish = progress; return new Promise(resolve => {finish = resolve;}); });
    const active = port(); handler.connect(active); active.onMessage.fire(request); await flush(); handler.cancelTab(9); expect(active.postMessage).not.toHaveBeenCalled(); handler.cancelTab(1); publish({kind: 'text', text: 'late'}); finish(success); await flush();
    expect(active.postMessage).toHaveBeenCalledTimes(1); expect(active.postMessage.mock.calls[0][0].response.cancelled).toBe(true);
  });
  it('replaces same-document work, bounds parallel pages and cancels all owners', async () => {
    const {handler, deps} = setup(); deps.run.mockImplementation(() => new Promise(() => {}));
    const first = port(); handler.connect(first); first.onMessage.fire(request); const second = port(); handler.connect(second); second.onMessage.fire({...request, requestId: 'write-2'});
    expect(first.postMessage.mock.calls[0][0].response.cancelled).toBe(true);
    for (let i = 2; i <= 4; i++) { const p = port({id: 'ext', url: 'https://github.com/a', tab: {id: i}}); handler.connect(p); p.onMessage.fire(request); }
    const limited = port({id: 'ext', url: 'https://github.com/a', tab: {id: 5}}); handler.connect(limited); limited.onMessage.fire(request); expect(limited.postMessage.mock.calls[0][0].response.error).toContain('其他'); handler.cancelAll();
  });
  it('extends 35s idle timeout on progress and onActivity (reasoning chunks) and enforces the 120s hard cap', async () => {
    vi.useFakeTimers();
    let publish!: (value: WritingProgress) => void;
    let notifyActivity!: () => void;
    const {handler, deps} = setup();
    deps.run.mockImplementation(async (_r, _s, progress, _sender, onActivity) => {
      publish = progress;
      notifyActivity = onActivity!;
      return new Promise(() => {});
    });
    const p = port();
    handler.connect(p);
    p.onMessage.fire(request);
    await vi.advanceTimersByTimeAsync(0);
    // Alternate onActivity (reasoning chunks without visible text) and progress every 20s for 100s
    for (let i = 1; i <= 5; i++) {
      await vi.advanceTimersByTimeAsync(20000);
      if (i % 2 === 1) notifyActivity();
      else publish({kind: 'text', text: `chunk-${i}`});
    }
    expect(p.postMessage.mock.calls.every(([m]) => m.type === 'progress')).toBe(true);
    // Hard cap hits at 120s total
    await vi.advanceTimersByTimeAsync(20001);
    expect(p.postMessage.mock.calls.at(-1)![0].response).toMatchObject({success: false, errorCode: 'timeout'});
    // Late onActivity after completion is a safe no-op
    notifyActivity();
  });
  it('closes idle timed-out work after 35s and blocks eligibility changes during streaming or completion', async () => {
    vi.useFakeTimers(); const {handler, deps} = setup(); deps.run.mockImplementation(() => new Promise(() => {})); const p = port(); handler.connect(p); p.onMessage.fire(request); await vi.advanceTimersByTimeAsync(35001); expect(p.postMessage.mock.calls.at(-1)![0].response).toMatchObject({error: expect.stringContaining('超时'), errorCode: 'timeout'});
    vi.useRealTimers();
    deps.run.mockImplementation(async (_r, _s, publish) => { deps.eligibility.mockReturnValue('blocked'); publish({kind: 'text', text: 'late'}); return success; });
    const changed = port(); handler.connect(changed); changed.onMessage.fire(request); await flush(); expect(changed.postMessage.mock.calls[0][0].response.cancelled).toBe(true);
    deps.eligibility.mockReturnValue(undefined); deps.run.mockImplementation(async () => { deps.eligibility.mockReturnValue('blocked'); return success; });
    const result = port(); handler.connect(result); result.onMessage.fire(request); await flush(); expect(result.postMessage.mock.calls[0][0].response.cancelled).toBe(true);
  });
  it('handles throwing transports and runtime failures without leaking listeners', async () => {
    const {handler, deps} = setup(); deps.run.mockRejectedValue(new Error('private error')); const p = port(); handler.connect(p); p.onMessage.fire(request); await flush(); expect(p.postMessage.mock.calls[0][0].response).toMatchObject({error: expect.stringContaining('未完成'), errorCode: 'unknown'});
    const broken = port(); broken.postMessage.mockImplementation(() => { throw new Error('closed'); }); handler.connect(broken); broken.onMessage.fire(request); await flush(); expect(broken.onMessage.listeners.size).toBe(0);
  });
});
