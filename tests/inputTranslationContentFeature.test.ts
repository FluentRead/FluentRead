import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {services} from '@/src/core/config/catalog';
import {Config} from '@/src/core/config/model';

const editable = vi.hoisted(() => ({
    replaceEditableText: vi.fn(),
    readEditableCaretState: vi.fn(),
}));

vi.mock('@/src/features/input-translation/content/editableHost', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/src/features/input-translation/content/editableHost')>(),
    replaceEditableText: editable.replaceEditableText,
    readEditableCaretState: editable.readEditableCaretState,
}));

import {
    classifyInputTranslationErrorKey,
    createInputTranslationContentFeature,
    inputBoxTranslationConfigKey,
    isInputBoxTranslationEnabled,
    setInputBoxText,
    INPUT_TRANSLATION_TIMEOUT_MS,
    type InputTranslationContentConfig,
} from '@/src/features/input-translation/content';
import {createInputTranslationTooltipController, getViewportElementRect} from '@/src/features/input-translation/content/tooltipUi';
import {createOptionalContentFeatureRuntime} from '@/src/app/content/optionalFeatures';

type Listener = (event: any) => unknown;

class FakeDocument {
    activeElement: Element | null = null;
    documentElement: {lang: string} | undefined = {lang: ''};
    listeners = new Map<string, Listener[]>();

    addEventListener(type: string, listener: Listener, options?: AddEventListenerOptions): void {
        const listeners = this.listeners.get(type) || [];
        listeners.push(listener);
        this.listeners.set(type, listeners);
        expect(options).toBeTruthy();
    }

    async emit(type: string, event: Record<string, unknown>): Promise<void> {
        for (const listener of this.listeners.get(type) || []) await listener(event);
    }

    createElement(tagName: string): any {
        return fakeElement(tagName);
    }
}

function fakeClassList() {
    const values = new Set<string>();
    return {
        values,
        add: vi.fn((name: string) => values.add(name)),
        remove: vi.fn((...names: string[]) => names.forEach(name => values.delete(name))),
    };
}

function fakeElement(tagName: string, attributes: Record<string, string> = {}): any {
    const attrs: Record<string, string> = {...attributes};
    const element: any = {
        tagName: tagName.toUpperCase(),
        value: '',
        selectionStart: 0,
        selectionEnd: 0,
        innerText: '',
        textContent: '',
        type: 'text',
        isContentEditable: false,
        style: {},
        children: [] as any[],
        get firstChild() { return element.children[0] ?? null; },
        classList: fakeClassList(),
        dispatchEvent: vi.fn(),
        addEventListener: vi.fn((type: string, listener: Listener) => {
            element.listeners ||= new Map<string, Listener[]>();
            const listeners = element.listeners.get(type) || [];
            listeners.push(listener);
            element.listeners.set(type, listeners);
        }),
        appendChild: vi.fn((child: any) => { element.children.push(child); return child; }),
        removeChild: vi.fn((child: any) => {
            const idx = element.children.indexOf(child);
            if (idx >= 0) element.children.splice(idx, 1);
            return child;
        }),
        closest: vi.fn(() => null),
        querySelector: vi.fn(() => null),
        getAttribute: vi.fn((name: string) => attrs[name] ?? null),
        setAttribute: vi.fn((name: string, value: string) => { attrs[name] = value; }),
        getBoundingClientRect: vi.fn(() => ({left: 10, width: 80, bottom: 20})),
    };
    return element;
}

function collectNodes(root: any): any[] {
    if (!root) return [];
    const result: any[] = [root];
    for (const child of root.children || []) result.push(...collectNodes(child));
    return result;
}

function findTooltipButton(tooltip: any, action?: string): any {
    const buttons = collectNodes(tooltip).filter(node => node.tagName === 'BUTTON');
    if (action) return buttons.find(btn => btn.getAttribute('data-action') === action);
    return buttons.at(-1);
}

function findTooltipText(tooltip: any): string {
    return collectNodes(tooltip).map(node => node.textContent || '').filter(Boolean).join(' ');
}

function trustedKey(event: Record<string, unknown> = {}): any {
    return {
        isTrusted: true,
        key: '',
        code: '',
        ctrlKey: false,
        shiftKey: false,
        repeat: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        ...event,
    };
}

function createUiFactory(records: any[]) {
    return vi.fn(async (_ctx: unknown, options: any) => {
        const container = fakeElement('div');
        const ui: any = {
            shadowHost: fakeElement('div'),
            mounted: null,
            remove: vi.fn(),
            mount: vi.fn(() => {
                ui.mounted = options.onMount(container);
            }),
        };
        records.push({options, container, ui});
        return ui;
    });
}

function viewportEventTarget() {
    const listeners = new Map<string, Set<Listener>>();
    return {
        listeners,
        addEventListener: vi.fn((type: string, listener: Listener, _options?: unknown) => {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(listener);
        }),
        removeEventListener: vi.fn((type: string, listener: Listener, _options?: unknown) => {
            listeners.get(type)?.delete(listener);
        }),
        emit(type: string) { for (const listener of [...(listeners.get(type) || [])]) listener({type}); },
    };
}

function mountHarness(overrides: {
    config?: Partial<InputTranslationContentConfig>;
    isSiteDisabled?: () => boolean;
    sendMessage?: (message: unknown) => Promise<unknown>;
    generation?: () => number;
    createUi?: any;
} = {}) {
    const fakeDocument = new FakeDocument();
    const tooltipRecords: any[] = [];
    const config: InputTranslationContentConfig = {
        on: true,
        inputBoxTranslationTrigger: 'ctrl_enter',
        inputBoxTranslationTarget: 'zh',
        animations: false,
        ...overrides.config,
    };
    const sendMessage = vi.fn((message: any) => message.type === 'fluentReadTranslationCancel'
        ? Promise.resolve({success: true})
        : (overrides.sendMessage || (async () => ({success: true, translatedText: '你好'})))(message));
    const logger = {error: vi.fn()};
    const feature = createInputTranslationContentFeature({
        context: {onInvalidated: vi.fn()} as any,
        config,
        document: fakeDocument as unknown as Document,
        isSiteDisabled: overrides.isSiteDisabled || (() => false),
        readConfigGeneration: overrides.generation || (() => 0),
        sendMessage,
        createUi: overrides.createUi || createUiFactory(tooltipRecords) as any,
        logger,
    });
    const controller = new AbortController();
    feature.mount(controller.signal);

    return {config, controller, fakeDocument, feature, logger, sendMessage, tooltipRecords};
}

beforeEach(() => {
    editable.replaceEditableText.mockReset().mockResolvedValue('replaced');
    editable.readEditableCaretState.mockReset().mockReturnValue(null);
});

afterEach(() => {
    vi.useRealTimers();
});

describe('input translation content feature', () => {
    it.each([
        ['auto', 'fr-CA', 'fr'],
        ['auto', 'zh-HK', 'zh-Hant'],
        ['auto', 'zh-CN', 'zh-Hans'],
        ['auto', 'und', 'en'],
        ['auto', '', 'en'],
        ['auto', 'la', 'en'],
        ['auto', undefined, 'en'],
        ['ja', 'fr', 'ja'],
    ])('PR #1389: requests %s on a %s page with concrete target %s', async (setting, pageLanguage, expected) => {
        const h = mountHarness({config: {inputBoxTranslationTarget: setting}});
        const input = fakeElement('textarea');
        input.value = 'A reply to translate';
        h.fakeDocument.activeElement = input;
        h.fakeDocument.documentElement = pageLanguage === undefined ? undefined : {lang: pageLanguage};
        await h.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(h.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'inputBoxTranslation', text: 'A reply to translate', targetLang: expected,
        }));
        h.controller.abort();
    });

    it('PR #1389 + #1430: prioritizes explicit /lang override > <html lang> > default en', async () => {
        const h = mountHarness({
            config: {
                inputBoxTranslationTrigger: 'ctrl_enter',
                inputBoxTranslationTarget: 'auto',
                inputBoxTranslationDelimiterEnabled: true,
                inputBoxTranslationDelimiter: '//',
            },
        });
        const input = fakeElement('textarea');
        h.fakeDocument.activeElement = input;
        h.fakeDocument.documentElement = {lang: 'fr-CA'};

        // 1) Explicit /ja inline directive overrides <html lang="fr-CA">
        input.value = 'Hi /ja 明天见';
        input.selectionStart = input.selectionEnd = input.value.length;
        await h.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(h.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
            type: 'inputBoxTranslation', text: '明天见', targetLang: 'ja',
        }));

        // 2) Plain // delimiter without /lang follows <html lang="fr-CA"> -> fr
        input.value = 'Hi // 明天见';
        input.selectionStart = input.selectionEnd = input.value.length;
        await h.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(h.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
            type: 'inputBoxTranslation', text: '明天见', targetLang: 'fr',
        }));

        // 3) Missing <html lang> falls back to default 'en'
        h.fakeDocument.documentElement = {lang: ''};
        input.value = 'Hi // 明天见';
        input.selectionStart = input.selectionEnd = input.value.length;
        await h.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(h.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
            type: 'inputBoxTranslation', text: '明天见', targetLang: 'en',
        }));
        h.controller.abort();
    });

    it.each(['restore','triple-cleanup'])('a late %s write cannot release the newer editor write lease',async phase=>{
        const h=mountHarness({config:{inputBoxTranslationTrigger:phase==='restore'?'ctrl_enter':'triple_equal'}}),rich=fakeElement('div',{contenteditable:'true'});rich.innerText=rich.value='Hello';h.fakeDocument.activeElement=rich;
        if(phase==='restore')await h.fakeDocument.emit('keydown',trustedKey({key:'Enter',ctrlKey:true}));
        else for(let i=0;i<2;i++){
            editable.readEditableCaretState.mockReturnValue({text:rich.innerText,caret:rich.innerText.length});await h.fakeDocument.emit('keydown',trustedKey({key:'=',code:'Equal'}));
            rich.value+='=';rich.innerText+='=';editable.readEditableCaretState.mockReturnValue({text:rich.innerText,caret:rich.innerText.length});await h.fakeDocument.emit('input',{target:rich});
        }
        let oldFinish!:(value:string)=>void,newFinish!:(value:string)=>void,oldSignal!:AbortSignal,newSignal!:AbortSignal;
        editable.replaceEditableText.mockImplementationOnce((_element,_text,_guard,_mode,_symbol,signal)=>{oldSignal=signal;return new Promise(resolve=>{oldFinish=resolve;});});
        let oldTask=Promise.resolve();
        if(phase==='restore'){const restore=findTooltipButton(h.tooltipRecords.at(-1).ui.mounted,'restore');restore.listeners.get('click')[0]({isTrusted:true,preventDefault:vi.fn(),stopPropagation:vi.fn()});}
        else {editable.readEditableCaretState.mockReturnValue({text:rich.innerText,caret:rich.innerText.length});oldTask=h.fakeDocument.emit('keydown',trustedKey({key:'=',code:'Equal'}));}
        await vi.waitFor(()=>expect(oldSignal).toBeInstanceOf(AbortSignal));h.feature.invalidate();h.config.inputBoxTranslationTrigger='ctrl_enter';rich.innerText='New source';
        editable.replaceEditableText.mockImplementationOnce((_element,_text,_guard,_mode,_symbol,signal)=>{newSignal=signal;return new Promise(resolve=>{newFinish=resolve;});});
        const running=h.fakeDocument.emit('keydown',trustedKey({key:'Enter',ctrlKey:true}));await vi.waitFor(()=>expect(newSignal).toBeInstanceOf(AbortSignal));
        oldFinish('stale');await oldTask;for(let i=0;i<10;i++)await Promise.resolve();
        await h.fakeDocument.emit('paste',{isTrusted:false,target:rich});expect(newSignal.aborted).toBe(false);
        await h.fakeDocument.emit('paste',{isTrusted:true,target:rich});expect(newSignal.aborted).toBe(true);newFinish('stale');await running;
        expect(rich.innerText).toBe('New source');h.controller.abort();
    });
    it('does not cancel a native form control merely because it loses focus',async()=>{
        let release!:(value:unknown)=>void;const h=mountHarness({sendMessage:()=>new Promise(resolve=>{release=resolve;})}),input=fakeElement('textarea');input.value='Hello';h.fakeDocument.activeElement=input;
        const running=h.fakeDocument.emit('keydown',trustedKey({key:'Enter',ctrlKey:true}));await vi.waitFor(()=>expect(h.sendMessage).toHaveBeenCalledOnce());
        h.fakeDocument.activeElement=fakeElement('input');await h.fakeDocument.emit('focusout',{target:input});release({success:true,translatedText:'Translated'});await running;
        expect(input.value).toBe('Translated');expect(h.sendMessage.mock.calls.some(([message])=>message.type==='fluentReadTranslationCancel')).toBe(false);h.controller.abort();
    });
    it('an old retry action does not translate an edited draft',async()=>{
        const h=mountHarness({sendMessage:async()=>({success:false,error:'controlled provider failure'})}),input=fakeElement('textarea');input.value='Hello';h.fakeDocument.activeElement=input;
        await h.fakeDocument.emit('keydown',trustedKey({key:'Enter',ctrlKey:true}));const retry=findTooltipButton(h.tooltipRecords.at(-1).ui.mounted,'retry');input.value='Edited draft';
        retry.listeners.get('click')[0]({isTrusted:true,preventDefault:vi.fn(),stopPropagation:vi.fn()});for(let i=0;i<10;i++)await Promise.resolve();
        expect(h.sendMessage).toHaveBeenCalledOnce();expect(input.value).toBe('Edited draft');h.controller.abort();
    });
    it('a queued cancel action from the previous request cannot cancel its successor',async()=>{
        const replies:Array<(value:unknown)=>void>=[],h=mountHarness({sendMessage:()=>new Promise(resolve=>replies.push(resolve))}),input=fakeElement('textarea');input.value='Hello';h.fakeDocument.activeElement=input;
        const first=h.fakeDocument.emit('keydown',trustedKey({key:'Enter',ctrlKey:true}));await vi.waitFor(()=>expect(replies).toHaveLength(1));const cancel=findTooltipButton(h.tooltipRecords.at(-1).ui.mounted,'cancel');
        h.feature.invalidate();await first;input.value='New source';const next=h.fakeDocument.emit('keydown',trustedKey({key:'Enter',ctrlKey:true}));await vi.waitFor(()=>expect(replies).toHaveLength(2));
        cancel.listeners.get('click')[0]({isTrusted:true,preventDefault:vi.fn(),stopPropagation:vi.fn()});
        expect(h.sendMessage.mock.calls.filter(([message])=>message.type==='fluentReadTranslationCancel')).toHaveLength(1);replies[1]({success:true,translatedText:'Current answer'});await next;expect(input.value).toBe('Current answer');h.controller.abort();
    });
    it('reentrant host class cleanup cannot keep stale input visuals or revive a cancelled request',async()=>{
        let release!:(value:unknown)=>void;const h=mountHarness({sendMessage:()=>new Promise(resolve=>{release=resolve;})}),input=fakeElement('textarea');input.value='Hello';h.fakeDocument.activeElement=input;
        const running=h.fakeDocument.emit('keydown',trustedKey({key:'Enter',ctrlKey:true}));await vi.waitFor(()=>expect(h.sendMessage).toHaveBeenCalledOnce());
        input.classList.remove.mockImplementationOnce(()=>h.feature.invalidate());h.feature.invalidate();release({success:true,translatedText:'Stale answer'});await running;
        expect(input.value).toBe('Hello');expect(input.classList.values.has('fluent-input-translating')).toBe(false);h.controller.abort();
    });
    it('does not report a late restore failure after the input feature has been disposed',async()=>{
        const h=mountHarness(),rich=fakeElement('div',{contenteditable:'true'});rich.innerText='Hello';h.fakeDocument.activeElement=rich;
        await h.fakeDocument.emit('keydown',trustedKey({key:'Enter',ctrlKey:true}));let reject!:(error:Error)=>void,started=false;
        editable.replaceEditableText.mockImplementationOnce(()=>{started=true;return new Promise((_resolve,fail)=>{reject=fail;});});
        const restore=findTooltipButton(h.tooltipRecords.at(-1).ui.mounted,'restore');restore.listeners.get('click')[0]({isTrusted:true,preventDefault:vi.fn(),stopPropagation:vi.fn()});
        await vi.waitFor(()=>expect(started).toBe(true));h.controller.abort();reject(Error('late host restore failure'));
        for(let i=0;i<10;i++)await Promise.resolve();expect(h.logger.error).not.toHaveBeenCalled();
    });
    it('keeps a new user draft when the background cancellation notification rejects', async () => {
        let release!:(value:unknown)=>void;
        const harness=mountHarness({sendMessage:()=>new Promise(resolve=>{release=resolve;})});
        harness.sendMessage.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;})).mockRejectedValueOnce(new Error('background channel closed'));
        const input=fakeElement('textarea');input.value='Original draft';harness.fakeDocument.activeElement=input;
        const work=harness.fakeDocument.emit('keydown',trustedKey({key:'Enter',ctrlKey:true}));
        await vi.waitFor(()=>expect(harness.sendMessage).toHaveBeenCalledOnce());
        input.value='Updated draft';harness.controller.abort();await work;
        release({success:true,translatedText:'迟到译文'});await Promise.resolve();await Promise.resolve();
        expect(input.value).toBe('Updated draft');expect(harness.logger.error).not.toHaveBeenCalled();
        expect(harness.sendMessage.mock.calls[1][0]).toEqual({type:'fluentReadTranslationCancel',clientRequestId:harness.sendMessage.mock.calls[0][0].clientRequestId});
    });
    it('含 AI 的输入组合准确沿用 AI 超时预算，AI 超时变更作废组合事务，超时仍发送精确取消', async () => {
        vi.useFakeTimers();
        const config = new Config();
        config.inputBoxTranslationTrigger = 'ctrl_enter';config.inputBoxTranslationTarget = 'zh';
        config.inputBoxTranslationService = 'composite:input-timeout';config.aiRequestTimeoutMs = 90_000;
        config.compositeTranslationProviders = [{id: 'composite:input-timeout', name: 'Input timeout', strategy: 'sequential',
            services: ['openai', 'google'], timeoutMs: 12_000}];
        let release!: (response: unknown) => void;
        const harness = mountHarness({config, sendMessage: () => new Promise(resolve => {release = resolve;})});
        const connectionKey = inputBoxTranslationConfigKey(harness.config);
        const input = fakeElement('textarea');input.value = 'Hello';harness.fakeDocument.activeElement = input;
        const pending = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.advanceTimersByTimeAsync(0);
        expect(harness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({type: 'inputBoxTranslation', requestTimeoutMs: 90_000}));
        harness.config.aiRequestTimeoutMs = 10_000;
        expect(inputBoxTranslationConfigKey(harness.config)).not.toBe(connectionKey);
        await vi.advanceTimersByTimeAsync(91_000);
        await pending;
        const clientRequestId = harness.sendMessage.mock.calls[0][0].clientRequestId;
        expect(harness.sendMessage).toHaveBeenLastCalledWith({type: 'fluentReadTranslationCancel', clientRequestId});
        input.value = '用户的新草稿';release({success: true, translatedText: '迟到译文'});await vi.advanceTimersByTimeAsync(0);
        expect(input.value).toBe('用户的新草稿');harness.controller.abort();expect(vi.getTimerCount()).toBe(0);
    });

    it('慢提示挂载不阻塞请求或提交，迟到 loading 不覆盖成功状态', async () => {
        const records: any[] = [];
        const base = createUiFactory(records);
        let release!: () => void;
        let first = true;
        const harness = mountHarness({createUi: async (context: unknown, options: unknown) => {
            const ui = await base(context, options);
            if (first) { first = false; await new Promise<void>(resolve => { release = resolve; }); }
            return ui;
        }});
        const input = fakeElement('textarea');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(input.value).toBe('你好');
        expect(findTooltipText(records.at(-1).ui.mounted)).toContain('已翻译');
        release();
        await vi.waitFor(() => expect(records[0].ui.remove).toHaveBeenCalledOnce());
        expect(records[0].ui.mount).not.toHaveBeenCalled();
    });

    it('重复触发沿用进行中请求，取消不等待后台响应且发送精确请求 ID', async () => {
        const harness = mountHarness({config: {service: services.deepseek, aiRequestTimeoutMs: 300_000},
            sendMessage: () => new Promise(() => {})});
        const input = fakeElement('textarea');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;
        const running = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(harness.sendMessage).toHaveBeenCalledOnce());
        for (let count = 0; count < 5; count += 1) {
            await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        }
        expect(harness.sendMessage).toHaveBeenCalledOnce();
        const button = findTooltipButton(harness.tooltipRecords[0].ui.mounted, 'cancel');
        const down = {preventDefault: vi.fn()};
        button.listeners.get('mousedown')[0](down);
        expect(down.preventDefault).toHaveBeenCalledOnce();
        button.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await running;
        expect(input.value).toBe('Hello');
        expect(harness.sendMessage).toHaveBeenLastCalledWith({type: 'fluentReadTranslationCancel',
            clientRequestId: harness.sendMessage.mock.calls[0][0].clientRequestId});
    });

    it.each([true, false])('富文本失焦后保留在途翻译，不抢回焦点或自动写入，并提供点击应用与恢复原文，focusout 事件=%s', async emitFocusOut => {
        let release!: (value: unknown) => void;
        const harness = mountHarness({sendMessage: () => new Promise(resolve => { release = resolve; })});
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = 'Hello';
        rich.focus = vi.fn(() => { harness.fakeDocument.activeElement = rich; });
        harness.fakeDocument.activeElement = rich;
        const running = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(harness.sendMessage).toHaveBeenCalledOnce());
        const other = fakeElement('input');
        harness.fakeDocument.activeElement = other;
        if (emitFocusOut) await harness.fakeDocument.emit('focusout', {target: rich, relatedTarget: other});
        release({success: true, translatedText: '你好'});
        await running;
        // 不发送取消、不抢焦点、不强行自动写入，但保留译文预览与「应用 / 复制 / 关闭」操作
        expect(harness.sendMessage.mock.calls.some(([msg]) => msg.type === 'fluentReadTranslationCancel')).toBe(false);
        expect(editable.replaceEditableText).not.toHaveBeenCalled();
        expect(harness.fakeDocument.activeElement).toBe(other);
        const mounted = harness.tooltipRecords.at(-1).ui.mounted;
        expect(findTooltipText(mounted)).toContain('译文已就绪');
        expect(findTooltipButton(mounted, 'copy')).toBeTruthy();
        expect(findTooltipButton(mounted, 'close')).toBeTruthy();
        const applyBtn = findTooltipButton(mounted, 'apply');
        expect(applyBtn).toBeTruthy();

        // 点击「应用」后聚焦原编辑器、写回译文并展示「恢复原文」按钮
        await applyBtn.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await vi.waitFor(() => expect(editable.replaceEditableText).toHaveBeenCalledWith(
            rich,
            '你好',
            expect.any(Function),
            'all',
            '',
            expect.any(AbortSignal),
        ));
        expect(rich.focus).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'restore')).toBeTruthy());
        harness.controller.abort();
    });

    it('富文本失焦期间切回原编辑器可直接写回；点击关闭或应用遇失焦/草稿已改/宿主拒绝均安全降级', async () => {
        // 1. 失焦后在译文返回前重新聚焦原编辑器 -> 直接自动写回
        let release!: (value: unknown) => void;
        const harness = mountHarness({sendMessage: () => new Promise(resolve => { release = resolve; })});
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = 'Hello again';
        rich.focus = vi.fn(() => { harness.fakeDocument.activeElement = rich; });
        harness.fakeDocument.activeElement = rich;
        const running1 = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(harness.sendMessage).toHaveBeenCalledTimes(1));
        const other = fakeElement('input');
        harness.fakeDocument.activeElement = other;
        await harness.fakeDocument.emit('focusout', {target: rich, relatedTarget: other});
        harness.fakeDocument.activeElement = rich;
        release({success: true, translatedText: '再次你好'});
        await running1;
        expect(editable.replaceEditableText).toHaveBeenCalledWith(
            rich,
            '再次你好',
            expect.any(Function),
            'all',
            '',
            expect.any(AbortSignal),
        );

        // 2. 失焦就绪提示点击关闭直接隐藏
        rich.innerText = 'Block me';
        harness.fakeDocument.activeElement = rich;
        const running2 = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(harness.sendMessage).toHaveBeenCalledTimes(2));
        harness.fakeDocument.activeElement = other;
        await harness.fakeDocument.emit('focusout', {target: rich, relatedTarget: other});
        release({success: true, translatedText: '屏蔽测试'});
        await running2;
        const closeBtn = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'close');
        closeBtn.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});

        // 3. 写入中途失焦（writeOwnedText 返回 false 但会话未修改且已失焦）-> 展示失焦就绪预览
        rich.innerText = 'Mid write blur';
        harness.fakeDocument.activeElement = rich;
        editable.replaceEditableText.mockImplementationOnce(async () => {
            harness.fakeDocument.activeElement = other;
            return 'unsupported';
        });
        const running3 = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(harness.sendMessage).toHaveBeenCalledTimes(3));
        release({success: true, translatedText: '中途失焦'});
        await running3;
        expect(findTooltipText(harness.tooltipRecords.at(-1).ui.mounted)).toContain('译文已就绪');

        // 点击应用时若草稿已改动则安全跳过
        const applyBtnStale = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'apply');
        rich.innerText = 'User typed something else';
        await applyBtnStale.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        expect(rich.innerText).toBe('User typed something else');

        // 4. 聚焦后宿主仍拒绝写入 -> 回落 tooltipPreviewTitle
        rich.innerText = 'Host blocks apply';
        harness.fakeDocument.activeElement = rich;
        const running4 = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(harness.sendMessage).toHaveBeenCalledTimes(4));
        harness.fakeDocument.activeElement = other;
        release({success: true, translatedText: '宿主拒绝'});
        await running4;
        editable.replaceEditableText.mockResolvedValueOnce('unsupported');
        const applyBtnBlocked = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'apply');
        await applyBtnBlocked.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await vi.waitFor(() => expect(findTooltipText(harness.tooltipRecords.at(-1).ui.mounted)).toContain('限制自动写入'));
        harness.controller.abort();
    });

    it('无关输入事件不读取完整编辑器快照，其他输入框的 Esc 不吞键', async () => {
        const harness = mountHarness({sendMessage: () => new Promise(() => {})});
        const input = fakeElement('textarea');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;
        const running = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(harness.sendMessage).toHaveBeenCalledOnce());
        const other = fakeElement('div', {contenteditable: 'true'});
        Object.defineProperty(other, 'innerText', {get: () => { throw new Error('unrelated layout read'); }});
        harness.fakeDocument.activeElement = other;
        await harness.fakeDocument.emit('input', {target: other});
        const escape = trustedKey({key: 'Escape'});
        await harness.fakeDocument.emit('keydown', escape);
        expect(escape.preventDefault).not.toHaveBeenCalled();
        harness.controller.abort();
        await running;
    });

    it('消息不返回时有界超时取消后台，重试使用新的请求 ID', async () => {
        vi.useFakeTimers();
        let attempts = 0;
        const harness = mountHarness({sendMessage: async () => {
            if (++attempts === 1) return new Promise(() => {});
            return {success: true, translatedText: '你好'};
        }});
        const input = fakeElement('textarea');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;
        const running = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.advanceTimersByTimeAsync(INPUT_TRANSLATION_TIMEOUT_MS);
        await running;
        expect(input.value).toBe('Hello');
        expect(harness.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({type: 'fluentReadTranslationCancel'}));
        const retry = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'retry');
        expect(retry.textContent).toBe('重试');
        retry.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await vi.advanceTimersByTimeAsync(0);
        expect(input.value).toBe('你好');
        const ids = harness.sendMessage.mock.calls.filter(([message]) => message.type === 'inputBoxTranslation').map(([message]) => message.clientRequestId);
        expect(new Set(ids).size).toBe(2);
        harness.controller.abort();
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
        [{service: services.microsoft, inputBoxTranslationService: services.deepseek}, 120_000],
        [{service: services.deepseek, aiRequestTimeoutMs: 300_000}, 300_000],
    ] as const)('实际 AI 输入服务沿用冻结的 %j 预算，超过旧60秒仍可完成', async (config, budget) => {
        vi.useFakeTimers();
        let release!: (response: unknown) => void;
        const harness = mountHarness({config, sendMessage: () => new Promise(resolve => {release = resolve;})});
        const input = fakeElement('textarea');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;
        const running = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.advanceTimersByTimeAsync(60_001);
        expect(harness.sendMessage).toHaveBeenCalledOnce();
        expect(harness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({type: 'inputBoxTranslation', requestTimeoutMs: budget}));
        expect(input.value).toBe('Hello');
        release({success: true, translatedText: '你好'});
        await running;
        expect(input.value).toBe('你好');
        harness.controller.abort();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('自定义 AI 截止多留一秒收口，取消后迟到结果不写入新草稿', async () => {
        vi.useFakeTimers();
        let release!: (response: unknown) => void;
        const harness = mountHarness({config: {service: services.deepseek, aiRequestTimeoutMs: 75_000},
            sendMessage: () => new Promise(resolve => {release = resolve;})});
        const input = fakeElement('textarea');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;
        const running = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.advanceTimersByTimeAsync(75_000);
        expect(harness.sendMessage).toHaveBeenCalledOnce();
        expect(harness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({requestTimeoutMs: 75_000}));
        await vi.advanceTimersByTimeAsync(1_000);
        await running;
        expect(harness.sendMessage).toHaveBeenLastCalledWith({type: 'fluentReadTranslationCancel',
            clientRequestId: harness.sendMessage.mock.calls[0][0].clientRequestId});
        input.value = '继续写新草稿';
        release({success: true, translatedText: '迟到译文'});
        await vi.advanceTimersByTimeAsync(0);
        expect(input.value).toBe('继续写新草稿');
        harness.controller.abort();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('AI 超时设置变更作废输入事务，机器服务忽略该设置，旧结果不覆盖新内容', async () => {
        vi.useFakeTimers();
        let generation = 0;
        let release!: (response: unknown) => void;
        const harness = mountHarness({config: {service: services.deepseek, aiRequestTimeoutMs: 120_000},
            generation: () => generation, sendMessage: () => new Promise(resolve => {release = resolve;})});
        const before = inputBoxTranslationConfigKey(harness.config);
        const input = fakeElement('textarea');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;
        const running = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.advanceTimersByTimeAsync(0);
        harness.config.aiRequestTimeoutMs = 600_000;
        expect(inputBoxTranslationConfigKey(harness.config)).not.toBe(before);
        generation += 1;
        harness.feature.invalidate();
        await running;
        input.value = '用户最新草稿';
        release({success: true, translatedText: '旧译文'});
        await vi.advanceTimersByTimeAsync(0);
        expect(input.value).toBe('用户最新草稿');
        expect(harness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({requestTimeoutMs: 120_000}));
        const machine = {...harness.config, inputBoxTranslationService: services.microsoft};
        expect(inputBoxTranslationConfigKey(machine)).toBe(inputBoxTranslationConfigKey({...machine, aiRequestTimeoutMs: 10_000}));
        harness.controller.abort();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('提示跟随滚动和视口尺寸变化，卸载清理定位监听', async () => {
        const harness = mountHarness();
        const view: any = {innerWidth: 390, innerHeight: 600, addEventListener: vi.fn(), removeEventListener: vi.fn()};
        (harness.fakeDocument as any).defaultView = view;
        const input = fakeElement('textarea');
        input.value = 'Hello';
        let rect = {left: 350, width: 80, top: 560, bottom: 590};
        input.getBoundingClientRect.mockImplementation(() => rect);
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const tooltip = harness.tooltipRecords.at(-1).ui.mounted;
        expect(tooltip.style.left).toBe('298px');
        const scrollCall = view.addEventListener.mock.calls.find(([type]: [string]) => type === 'scroll');
        const resizeCall = view.addEventListener.mock.calls.find(([type]: [string]) => type === 'resize');
        const onScroll = scrollCall[1];
        const onResize = resizeCall[1];
        rect = {left: 0, width: 80, top: 100, bottom: 130};
        onScroll();
        expect(tooltip.style.left).toBe('12px');
        expect(tooltip.style.top).toBe('142px');
        harness.controller.abort();
        expect(view.removeEventListener).toHaveBeenCalledWith('scroll', onScroll, true);
        expect(view.removeEventListener).toHaveBeenCalledWith('resize', onResize);
    });

    it('同帧的滚动与可见视口事件只测量一次，旧提示和卸载后的排队帧不再测量', async () => {
        const harness = mountHarness();
        const frames = new Map<number, FrameRequestCallback>();
        let nextFrame = 0;
        const viewport = Object.assign(viewportEventTarget(), {width: 390, height: 600, offsetLeft: 0, offsetTop: 0});
        const view = Object.assign(viewportEventTarget(), {
            innerWidth: 390, innerHeight: 600, visualViewport: viewport,
            requestAnimationFrame: vi.fn((callback: FrameRequestCallback) => {frames.set(++nextFrame, callback); return nextFrame;}),
            cancelAnimationFrame: vi.fn((id: number) => {frames.delete(id);}),
        });
        (harness.fakeDocument as any).defaultView = view;
        const input = fakeElement('textarea');input.value = 'Hello';harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const tooltip = harness.tooltipRecords.at(-1).ui.mounted;
        input.getBoundingClientRect.mockClear();tooltip.getBoundingClientRect.mockClear();
        for (let index = 0; index < 20; index++) {
            view.emit('scroll');view.emit('resize');viewport.emit('scroll');viewport.emit('resize');
        }
        expect(input.getBoundingClientRect).not.toHaveBeenCalled();
        expect(tooltip.getBoundingClientRect).not.toHaveBeenCalled();
        expect(frames.size).toBe(1);
        input.getBoundingClientRect.mockReturnValue({left: 0, width: 80, top: 100, bottom: 130});
        const [id, callback] = [...frames][0];frames.delete(id);callback(16);
        expect(input.getBoundingClientRect).toHaveBeenCalledOnce();
        expect(tooltip.getBoundingClientRect).toHaveBeenCalledOnce();
        expect(tooltip.style).toMatchObject({left: '12px', top: '142px'});
        view.emit('scroll');
        const oldCallback = [...frames.values()][0];
        input.value = 'New draft';await harness.fakeDocument.emit('input', {target: input});
        expect(frames.size).toBe(0);
        oldCallback(32);
        expect(input.getBoundingClientRect).toHaveBeenCalledOnce();
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        view.emit('scroll');
        const unmountedCallback = [...frames.values()][0];
        const measurements = input.getBoundingClientRect.mock.calls.length;
        harness.controller.abort();
        expect(frames.size).toBe(0);
        unmountedCallback(48);
        view.emit('scroll');viewport.emit('resize');
        expect(input.getBoundingClientRect).toHaveBeenCalledTimes(measurements);
        expect(harness.logger.error).not.toHaveBeenCalled();
    });

    it('键盘缩小与平移可见视口时重新夹边，卸载移除全部定位监听且不滚动宿主页', async () => {
        const records: any[] = [];
        const base = createUiFactory(records);
        const harness = mountHarness({createUi: (context: unknown, options: any) => base(context, {
            ...options,
            onMount(container: HTMLElement) {
                const tooltip = options.onMount(container);
                tooltip.getBoundingClientRect.mockImplementation(() => ({
                    width: Math.min(240, Number.parseFloat(tooltip.style.maxWidth)),
                    height: Math.min(100, Number.parseFloat(tooltip.style.maxHeight)),
                }));
                return tooltip;
            },
        })});
        const viewport = Object.assign(viewportEventTarget(), {width: 390, height: 280, offsetLeft: 20, offsetTop: 80});
        const view: any = Object.assign(viewportEventTarget(), {
            innerWidth: 390, innerHeight: 760, scrollX: 23, scrollY: 41, scrollTo: vi.fn(), visualViewport: viewport,
        });
        (harness.fakeDocument as any).defaultView = view;
        const input = fakeElement('textarea');
        input.value = 'Hello';
        let rect = {left: 350, width: 40, top: 300, bottom: 330};
        input.getBoundingClientRect.mockImplementation(() => rect);
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const tooltip = records.at(-1).ui.mounted;
        expect(tooltip.style).toMatchObject({left: '158px', top: '188px', maxWidth: '360px', maxHeight: '256px'});

        Object.assign(viewport, {width: 260, height: 220, offsetLeft: 40, offsetTop: 100});
        viewport.emit('resize');
        expect(tooltip.style).toMatchObject({left: '52px', top: '188px', maxWidth: '236px', maxHeight: '196px'});
        rect = {left: 100, width: 40, top: 160, bottom: 190};
        Object.assign(viewport, {offsetLeft: 60, offsetTop: 130});
        viewport.emit('scroll');
        expect(tooltip.style).toMatchObject({left: '72px', top: '202px'});
        expect(view.scrollTo).not.toHaveBeenCalled();
        expect([view.scrollX, view.scrollY]).toEqual([23, 41]);
        expect(input.value).toBe('你好');
        expect([...viewport.listeners.values()].map(listeners => listeners.size)).toEqual([1, 1]);

        harness.controller.abort();
        for (const listeners of viewport.listeners.values()) expect(listeners.size).toBe(0);
        for (const listeners of view.listeners.values()) expect(listeners.size).toBe(0);
        const previous = {...tooltip.style};
        viewport.emit('resize');
        viewport.emit('scroll');
        view.emit('scroll');
        expect(tooltip.style).toEqual(previous);
    });

    it('提示使用所属窗口的安全区并及时释放测量探针', async () => {
        const records: any[] = [];
        const base = createUiFactory(records);
        const harness = mountHarness({createUi: (context: unknown, options: any) => base(context, {
            ...options,
            onMount(container: HTMLElement) {
                const tooltip = options.onMount(container);
                tooltip.getBoundingClientRect.mockImplementation(() => {
                    expect(tooltip.style.maxWidth).toBe('348px');
                    expect(tooltip.style.maxHeight).toBe('206px');
                    return {width: 300, height: 120};
                });
                return tooltip;
            },
        })});
        const document: any = harness.fakeDocument;
        document.body = {appendChild: vi.fn()};
        const createElement = document.createElement.bind(document);
        document.createElement = vi.fn((tag: string) => {
            const node = createElement(tag);
            if (tag === 'span') node.remove = vi.fn();
            return node;
        });
        document.defaultView = Object.assign(viewportEventTarget(), {
            innerWidth: 390, innerHeight: 760, document,
            visualViewport: Object.assign(viewportEventTarget(), {width: 390, height: 280, offsetLeft: 20, offsetTop: 80}),
            getComputedStyle: vi.fn(() => ({paddingTop: '20px', paddingRight: '10px', paddingBottom: '30px', paddingLeft: '8px'})),
        });
        const input = fakeElement('textarea');
        input.value = 'Hello';
        input.getBoundingClientRect.mockReturnValue({left: 10, width: 80, top: 110, bottom: 140});
        document.activeElement = input;
        await document.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(records.at(-1).ui.mounted.style).toMatchObject({left: '40px', top: '152px'});
        expect(document.body.appendChild).toHaveBeenCalled();
        for (const [probe] of document.body.appendChild.mock.calls) expect(probe.remove).toHaveBeenCalledOnce();
        // 滚动帧复用缓存的安全区内缩，不再向 body 插入探针；尺寸变化才重新测量。
        const probes = document.body.appendChild.mock.calls.length;
        Object.assign(document.defaultView.visualViewport, {offsetTop: 100});
        document.defaultView.emit('scroll');
        expect(document.body.appendChild).toHaveBeenCalledTimes(probes);
        expect(records.at(-1).ui.mounted.style).toMatchObject({left: '40px', top: '152px'});
        document.defaultView.visualViewport.emit('resize');
        expect(document.body.appendChild).toHaveBeenCalledTimes(probes + 1);
        harness.controller.abort();
    });

    it('手动复制预览先按短窄可见区限制测量尺寸且不写入被拒绝的编辑宿主', async () => {
        const records: any[] = [];
        const base = createUiFactory(records);
        const harness = mountHarness({createUi: (context: unknown, options: any) => base(context, {
            ...options,
            onMount(container: HTMLElement) {
                const tooltip = options.onMount(container);
                tooltip.getBoundingClientRect.mockImplementation(() => ({
                    width: Math.min(320, Number.parseFloat(tooltip.style.maxWidth)),
                    height: Math.min(420, Number.parseFloat(tooltip.style.maxHeight)),
                }));
                return tooltip;
            },
        })});
        const viewport = Object.assign(viewportEventTarget(), {width: 220, height: 180, offsetLeft: 40, offsetTop: 100});
        (harness.fakeDocument as any).defaultView = Object.assign(viewportEventTarget(), {
            innerWidth: 390, innerHeight: 760, visualViewport: viewport,
        });
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = 'Hello';
        rich.getBoundingClientRect.mockReturnValue({left: 80, width: 80, top: 160, bottom: 180});
        harness.fakeDocument.activeElement = rich;
        editable.replaceEditableText.mockResolvedValueOnce('unsupported');
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const tooltip = records.at(-1).ui.mounted;
        expect(tooltip.style).toMatchObject({width: '320px', maxWidth: '196px', maxHeight: '156px', left: '52px', top: '112px'});
        expect(tooltip.className).toContain('has-preview');
        expect(tooltip.children[1]).toMatchObject({readOnly: true, value: '你好'});
        expect(tooltip.children[2].className).toBe('fluent-input-actions');
        expect(rich.innerText).toBe('Hello');
        harness.controller.abort();
    });

    it('58px可见区回收垂直留白，84px恢复原间距且卸载后不再重新定位', async () => {
        const records: any[] = [];
        const base = createUiFactory(records);
        const harness = mountHarness({createUi: (context: unknown, options: any) => base(context, {
            ...options,
            onMount(container: HTMLElement) {
                const tooltip = options.onMount(container);
                tooltip.getBoundingClientRect.mockImplementation(() => ({
                    width: Math.min(240, Number.parseFloat(tooltip.style.maxWidth)),
                    height: Math.min(400, Number.parseFloat(tooltip.style.maxHeight)),
                }));
                return tooltip;
            },
        })});
        const viewport = Object.assign(viewportEventTarget(), {width: 320, height: 58, offsetLeft: 20, offsetTop: 80});
        const view: any = Object.assign(viewportEventTarget(), {
            innerWidth: 390, innerHeight: 760, scrollX: 23, scrollY: 41, scrollTo: vi.fn(), visualViewport: viewport,
        });
        (harness.fakeDocument as any).defaultView = view;
        const input = fakeElement('textarea');
        input.value = 'Hello';
        input.getBoundingClientRect.mockReturnValue({left: 300, width: 40, top: 100, bottom: 130});
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const tooltip = records.at(-1).ui.mounted;
        expect(tooltip.style).toMatchObject({left: '88px', top: '80px', maxWidth: '296px', maxHeight: '58px', paddingBlock: '7px'});
        expect(Number.parseFloat(tooltip.style.maxHeight) - Number.parseFloat(tooltip.style.paddingBlock) * 2).toBe(44);

        viewport.height = 84;
        viewport.emit('resize');
        expect(tooltip.style).toMatchObject({left: '88px', top: '92px', maxWidth: '296px', maxHeight: '60px', paddingBlock: '8px'});
        expect(records.at(-1).ui.mounted).toBe(tooltip);
        viewport.height = 58;
        viewport.offsetTop = 140;
        viewport.emit('scroll');
        expect(tooltip.style).toMatchObject({left: '88px', top: '140px', maxWidth: '296px', maxHeight: '58px', paddingBlock: '7px'});
        expect(view.scrollTo).not.toHaveBeenCalled();
        expect([view.scrollX, view.scrollY]).toEqual([23, 41]);
        expect(input.value).toBe('你好');
        expect([...viewport.listeners.values()].map(listeners => listeners.size)).toEqual([1, 1]);

        harness.controller.abort();
        for (const listeners of viewport.listeners.values()) expect(listeners.size).toBe(0);
        for (const listeners of view.listeners.values()) expect(listeners.size).toBe(0);
        const lastStyle = {...tooltip.style};
        viewport.height = 84;
        viewport.emit('resize');
        view.emit('scroll');
        expect(tooltip.style).toEqual(lastStyle);
    });

    it.each(['keydown', 'compositionstart', 'paste', 'cut', 'ctrl_key'])('恢复原文等待期间的 %s 能立即取消写入', async type => {
        const harness = mountHarness();
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = 'Hello';
        harness.fakeDocument.activeElement = rich;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        let signal!: AbortSignal;
        editable.replaceEditableText.mockImplementationOnce((_element, _text, _guard, _mode, _symbol, value) => {
            signal = value;
            return new Promise(resolve => value.addEventListener('abort', () => resolve('stale'), {once: true}));
        });
        const restore = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'restore');
        restore.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await vi.waitFor(() => expect(signal).toBeInstanceOf(AbortSignal));
        restore.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        expect(editable.replaceEditableText).toHaveBeenCalledTimes(2);
        await harness.fakeDocument.emit(type === 'ctrl_key' ? 'keydown' : type,
            trustedKey({key: 'x', ctrlKey: type === 'ctrl_key', target: rich}));
        expect(signal.aborted).toBe(true);
    });

    it('完成后用户修改原文立即移除旧提示，迟到的自动移除不影响页面', async () => {
        vi.useFakeTimers();
        const harness = mountHarness();
        const input = fakeElement('textarea');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const success = harness.tooltipRecords.at(-1).ui;
        input.value = '继续写新草稿';
        await harness.fakeDocument.emit('input', {target: input});
        expect(success.remove).toHaveBeenCalledOnce();
        // 用户接手编辑后不再跟踪该输入框：后续按键不应再读取整份草稿快照。
        let draft = input.value;
        let reads = 0;
        Object.defineProperty(input, 'value', {configurable: true, get: () => {reads += 1; return draft;}, set: (value: string) => {draft = value;}});
        input.value = '继续写新草稿，再多写一些';
        await harness.fakeDocument.emit('input', {target: input});
        expect(reads).toBe(0);
        vi.advanceTimersByTime(8000);
        expect(success.remove).toHaveBeenCalledOnce();
        expect(input.value).toBe('继续写新草稿，再多写一些');
    });

    it('提示尚无测量宽度时仍在视口内定位，滚动后使用真实尺寸', async () => {
        const records: any[] = [];
        const base = createUiFactory(records);
        const harness = mountHarness({createUi: async (context: unknown, options: any) => {
            const ui = await base(context, {...options, onMount: (container: HTMLElement) => {
                const tooltip = options.onMount(container);
                tooltip.getBoundingClientRect.mockReturnValue({width: 0, height: 0});
                return tooltip;
            }});
            return ui;
        }});
        const view: any = {innerWidth: 390, innerHeight: 600, addEventListener: vi.fn(), removeEventListener: vi.fn()};
        (harness.fakeDocument as any).defaultView = view;
        const input = fakeElement('textarea');
        input.value = 'Hello';
        input.getBoundingClientRect.mockReturnValue({left: 350, width: 80, top: 560, bottom: 590});
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const tooltip = records.at(-1).ui.mounted;
        expect(tooltip.style.left).toBe('258px');
        expect(tooltip.style.top).toBe('504px');
        tooltip.getBoundingClientRect.mockReturnValue({width: 80, height: 20});
        view.addEventListener.mock.calls.at(-2)[1]();
        expect(tooltip.style.left).toBe('298px');
        harness.controller.abort();
    });

    it('原生控件失去写入所有权时不修改值或派发宿主输入事件', async () => {
        const input = fakeElement('textarea');
        input.value = '用户的新草稿';
        await expect(setInputBoxText(input, '旧译文', () => false)).resolves.toBe(false);
        expect(input.value).toBe('用户的新草稿');
        expect(input.dispatchEvent).not.toHaveBeenCalled();
    });

    it.each(['invalidate', 'unmount', 'config', 'disabled', 'site', 'readonly', 'disconnect'])
    ('宿主写入完成时发生 %s 不继续显示旧成功', async change => {
        let generation = 0;
        let siteDisabled = false;
        const harness = mountHarness({config: {animations: true}, generation: () => generation,
            isSiteDisabled: () => siteDisabled});
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = 'Hello';
        harness.fakeDocument.activeElement = rich;
        editable.replaceEditableText.mockImplementationOnce(() => {
            if (change === 'invalidate') harness.feature.invalidate();
            if (change === 'unmount') harness.controller.abort();
            if (change === 'config') generation += 1;
            if (change === 'disabled') harness.config.on = false;
            if (change === 'site') siteDisabled = true;
            if (change === 'readonly') rich.getAttribute.mockImplementation((name: string) => name === 'contenteditable' ? 'false' : null);
            if (change === 'disconnect') rich.isConnected = false;
            return 'replaced';
        });
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(rich.classList.add).not.toHaveBeenCalledWith('fluent-input-success');
        expect(harness.tooltipRecords).toHaveLength(1);
        harness.controller.abort();
    });

    it('旧写入返回前宿主同步启动新请求，旧成功不拆新loading或样式', async () => {
        let secondRun!: Promise<void>;
        let request = 0;
        const harness = mountHarness({config: {animations: true}, sendMessage: async () => {
            if (request++ === 0) return {success: true, translatedText: '你好'};
            return new Promise(() => {});
        }});
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = 'Hello';
        harness.fakeDocument.activeElement = rich;
        editable.replaceEditableText.mockImplementationOnce(() => {
            rich.innerText = '新的草稿';
            secondRun = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
            return 'replaced';
        });
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(harness.tooltipRecords).toHaveLength(2));
        const current = harness.tooltipRecords.at(-1).ui;
        expect(current.remove).not.toHaveBeenCalled();
        expect(rich.classList.values.has('fluent-input-translating')).toBe(true);
        expect(rich.classList.values.has('fluent-input-success')).toBe(false);
        harness.controller.abort();
        await secondRun;
    });

    it.each(['control', 'editable'] as const)('三连触发的 %s 清理已被取消时不重新启动翻译', async kind => {
        for (const change of ['invalidate', 'config', 'disabled']) {
            let generation = 0;
            const harness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_equal'}, generation: () => generation});
            const input = kind === 'control' ? fakeElement('textarea') : fakeElement('div', {contenteditable: 'true'});
            input.value = input.innerText = '原文';
            input.selectionStart = input.selectionEnd = 2;
            let caret = {text: input.innerText, caret: 2};
            editable.readEditableCaretState.mockImplementation(() => caret);
            harness.fakeDocument.activeElement = input;
            const key = () => trustedKey({key: '=', code: 'Equal'});
            for (let count = 0; count < 2; count += 1) {
                await harness.fakeDocument.emit('keydown', key());
                input.value += '=';
                input.innerText += '=';
                input.selectionStart = input.selectionEnd = input.value.length;
                caret = {text: input.innerText, caret: input.innerText.length};
                await harness.fakeDocument.emit('input', {target: input});
            }
            const cancelCleanup = () => {
                if (change === 'invalidate') harness.feature.invalidate();
                if (change === 'config') generation += 1;
                if (change === 'disabled') harness.config.on = false;
            };
            if (kind === 'control') input.dispatchEvent.mockImplementationOnce(cancelCleanup);
            else editable.replaceEditableText.mockImplementationOnce(() => {cancelCleanup(); return 'replaced';});
            await harness.fakeDocument.emit('keydown', key());
            expect(harness.sendMessage).not.toHaveBeenCalled();
            harness.controller.abort();
        }
    });

    it('成功提示等待挂载时取消仍完整移除所有动画与迟到UI', async () => {
        vi.useFakeTimers();
        const records: any[] = [];
        const base = createUiFactory(records);
        let release!: () => void;
        let calls = 0;
        const harness = mountHarness({config: {animations: true}, createUi: async (context: unknown, options: unknown) => {
            const ui = await base(context, options);
            if (++calls === 2) await new Promise<void>(resolve => {release = resolve;});
            return ui;
        }});
        const input = fakeElement('textarea');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;
        // 首次挂载挂起后直接进入成功提示，第二次 createUi 挂起并在挂载前被 invalidate 取消
        const firstGate = createUiFactory(records);
        let releaseFirst!: () => void;
        const harness2 = mountHarness({config: {animations: true}, createUi: async (context: unknown, options: unknown) => {
            const ui = await firstGate(context, options);
            if (++calls === 1) await new Promise<void>(resolve => {releaseFirst = resolve;});
            if (calls === 2) await new Promise<void>(resolve => {release = resolve;});
            return ui;
        }});
        harness.controller.abort();
        calls = 0;
        records.length = 0;
        harness2.fakeDocument.activeElement = input;
        const running = harness2.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        expect(input.classList.values.has('fluent-input-success')).toBe(true);
        harness2.feature.invalidate();
        expect(input.classList.values.size).toBe(0);
        releaseFirst();
        release();
        await running;
        expect(records[1].ui.mount).not.toHaveBeenCalled();
        expect(records[1].ui.remove).toHaveBeenCalledOnce();
        harness2.controller.abort();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('同步抛错的取消消息与宿主恢复异常不会变成未处理拒绝', async () => {
        const harness = mountHarness();
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = 'Hello';
        harness.fakeDocument.activeElement = rich;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        editable.replaceEditableText.mockRejectedValueOnce(new Error('host write failed'));
        const restore = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'restore');
        restore.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await vi.waitFor(() => expect(harness.logger.error).toHaveBeenCalledWith('输入框翻译操作失败:', expect.any(Error)));
        harness.sendMessage.mockImplementation((message: any) => {
            if (message.type === 'fluentReadTranslationCancel') throw new Error('context gone');
            return new Promise(() => {});
        });
        const running = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(harness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({type: 'inputBoxTranslation'})));
        harness.controller.abort();
        await running;
    });

    it('继承服务变更作废输入请求键，独立服务忽略网页默认变更', () => {
        const base = {on: true, service: 'google', inputBoxTranslationTrigger: 'triple_slash', inputBoxTranslationTarget: 'en', inputBoxTranslationService: ''};
        expect(inputBoxTranslationConfigKey(base)).not.toBe(inputBoxTranslationConfigKey({...base, service: 'microsoft'}));
        const independent = {...base, inputBoxTranslationService: 'deepseek'};
        expect(inputBoxTranslationConfigKey(independent)).toBe(inputBoxTranslationConfigKey({...independent, service: 'microsoft'}));
    });

    it.each([
        {isComposing: true}, {keyCode: 229}, {repeat: true},
        {altKey: true}, {metaKey: true}, {shiftKey: true},
    ])('Ctrl+Enter 不接管组合输入、长按或额外快捷键 %j', async extra => {
        const harness = mountHarness();
        const input = fakeElement('textarea');
        input.value = '正在输入';
        harness.fakeDocument.activeElement = input;
        const event = trustedKey({key: 'Enter', ctrlKey: true, ...extra});

        await harness.fakeDocument.emit('keydown', event);

        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(input.value).toBe('正在输入');
    });

    it.each([
        {isComposing: true}, {keyCode: 229}, {ctrlKey: true},
        {altKey: true}, {metaKey: true}, {shiftKey: true},
    ])('三连空格不吞掉 IME 选词或修饰键，并中断旧计数 %j', async extra => {
        const harness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_space'}});
        const input = fakeElement('textarea');
        input.value = '正在输入';
        harness.fakeDocument.activeElement = input;
        const space = () => trustedKey({key: ' ', code: 'Space'});
        await harness.fakeDocument.emit('keydown', space());
        await harness.fakeDocument.emit('keydown', space());
        const interrupted = trustedKey({key: ' ', code: 'Space', ...extra});
        await harness.fakeDocument.emit('keydown', interrupted);
        await harness.fakeDocument.emit('keydown', space());

        expect(interrupted.preventDefault).not.toHaveBeenCalled();
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(input.value).toBe('正在输入');
    });

    it.each(['success', 'error'])('切换输入目标后完整释放上个目标的 %s 动画类', async phase => {
        vi.useFakeTimers();
        const harness = mountHarness({
            config: {animations: true},
            sendMessage: async () => (phase === 'success'
                ? {success: true, translatedText: '翻译完成'}
                : {success: false, error: 'network error'}),
        });
        const first = fakeElement('input');
        first.value = 'Hello';
        first.classList.add('host-owned');
        harness.fakeDocument.activeElement = first;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(first.classList.values.has(`fluent-input-${phase}`)).toBe(true);

        const second = fakeElement('input');
        second.value = 'Second';
        harness.fakeDocument.activeElement = second;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        harness.feature.invalidate();
        vi.runAllTimers();

        expect(first.classList.values).toEqual(new Set(['host-owned']));
        expect(second.classList.values).toEqual(new Set());
    });

    it('请求完成后卸载 feature 仍清理宿主上的完成动画和 tooltip', async () => {
        vi.useFakeTimers();
        const harness = mountHarness({config: {animations: true}});
        const input = fakeElement('input');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));

        harness.controller.abort();
        vi.runAllTimers();

        expect(input.classList.values).toEqual(new Set());
        expect(harness.tooltipRecords.at(-1).ui.remove).toHaveBeenCalledOnce();
    });

    it('生成配置 key 并判断 feature 是否可用', () => {
        expect(inputBoxTranslationConfigKey({
            on: true,
            inputBoxTranslationTrigger: 'ctrl_enter',
            inputBoxTranslationTarget: 'en',
        })).toBe(JSON.stringify([true, 'ctrl_enter', 'en', 'replace', 600, 'freeTranslation', '', '', '']));
        expect(isInputBoxTranslationEnabled({on: true, inputBoxTranslationTrigger: 'ctrl_enter'}, false)).toBe(true);
        expect(isInputBoxTranslationEnabled({on: false, inputBoxTranslationTrigger: 'ctrl_enter'}, false)).toBe(false);
        expect(isInputBoxTranslationEnabled({on: true, inputBoxTranslationTrigger: 'disabled'}, false)).toBe(false);
        expect(isInputBoxTranslationEnabled({on: true, inputBoxTranslationTrigger: 'ctrl_enter'}, true)).toBe(false);
        expect(isInputBoxTranslationEnabled({on: true, inputBoxTranslationTrigger: 'custom', customInputBoxTranslationHotkey: ''}, false)).toBe(false);
        expect(isInputBoxTranslationEnabled({on: true, inputBoxTranslationTrigger: 'custom', customInputBoxTranslationHotkey: 'Alt+Enter'}, false)).toBe(true);
        expect(inputBoxTranslationConfigKey({
            on: true,
            inputBoxTranslationTrigger: 'custom',
            customInputBoxTranslationHotkey: 'Alt+Enter',
            inputBoxTranslationTarget: 'en',
        })).not.toBe(inputBoxTranslationConfigKey({
            on: true,
            inputBoxTranslationTrigger: 'custom',
            customInputBoxTranslationHotkey: 'Ctrl+Shift+T',
            inputBoxTranslationTarget: 'en',
        }));
    });

    it('支持自定义组合键与功能键触发输入框翻译，并兼容 Alt+Escape 与防重入', async () => {
        const harness = mountHarness({
            config: {
                inputBoxTranslationTrigger: 'custom',
                customInputBoxTranslationHotkey: 'Alt+Enter',
            },
            sendMessage: async () => ({success: true, translatedText: 'Translated'}),
        });
        const textarea = fakeElement('textarea');
        textarea.value = 'Hello world';
        harness.fakeDocument.activeElement = textarea;

        // 不匹配的按键和组合输入期间不触发
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', code: 'Enter'}));
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', code: 'Enter', altKey: true, isComposing: true}));
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', code: 'Enter', altKey: true, keyCode: 229}));
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', code: 'Enter', altKey: true, repeat: true}));
        expect(harness.sendMessage).not.toHaveBeenCalled();

        // 匹配 Alt+Enter 时阻止默认行为并翻译
        const altEnter = trustedKey({key: 'Enter', code: 'Enter', altKey: true});
        await harness.fakeDocument.emit('keydown', altEnter);
        expect(altEnter.preventDefault).toHaveBeenCalledOnce();
        expect(altEnter.stopPropagation).toHaveBeenCalledOnce();
        expect(textarea.value).toBe('Translated');

        // 支持 Ctrl+Shift+T 等带 Shift 的多修饰键组合
        harness.config.customInputBoxTranslationHotkey = 'Ctrl+Shift+T';
        textarea.value = 'Second draft';
        const combo = trustedKey({key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true});
        await harness.fakeDocument.emit('keydown', combo);
        expect(combo.preventDefault).toHaveBeenCalledOnce();
        expect(textarea.value).toBe('Translated');

        // 支持 F9 单功能键与 Alt+Escape（不被纯 Escape 取消逻辑拦截）
        harness.config.customInputBoxTranslationHotkey = 'F9';
        textarea.value = 'Third draft';
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'F9', code: 'F9'}));
        expect(textarea.value).toBe('Translated');

        harness.config.customInputBoxTranslationHotkey = 'Alt+Escape';
        textarea.value = 'Fourth draft';
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Escape', code: 'Escape', altKey: true}));
        expect(textarea.value).toBe('Translated');

        // 兼容旧 ctrl_enter 时，额外修饰键不会误触发
        harness.config.inputBoxTranslationTrigger = 'ctrl_enter';
        textarea.value = 'Keep untouched';
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', code: 'Enter', ctrlKey: true, altKey: true}));
        expect(textarea.value).toBe('Keep untouched');

        harness.controller.abort();
    });

    it('组合成员连接更新使输入事务失效，成员凭据只进入安全摘要', () => {
        const config: any = {on: true, inputBoxTranslationTrigger: 'ctrl_enter', inputBoxTranslationTarget: 'en', inputBoxTranslationService: 'composite:input',
            compositeTranslationProviders: [{id: 'composite:input', name: '输入组合', strategy: 'sequential', services: ['google', 'deepseek'], timeoutMs: 12_000}],
            token: {deepseek: 'synthetic-member-private'}, customBody: {}, model: {deepseek: 'fixture'},
        };
        const initial = inputBoxTranslationConfigKey(config);
        expect(initial).not.toContain('synthetic-member-private');
        config.token.openai = 'unrelated';
        expect(inputBoxTranslationConfigKey(config)).toBe(initial);
        for (const mutate of [() => {config.token.deepseek = 'changed';}, () => {config.customBody.google = '{"test":1}';},
            () => {config.compositeTranslationProviders[0].services.reverse();}, () => {config.model.deepseek = 'changed';}]) {
            const before = inputBoxTranslationConfigKey(config);
            mutate();
            expect(inputBoxTranslationConfigKey(config)).not.toBe(before);
        }
    });

    it('配置 key 只跟踪选中服务的模型、连接和凭据指纹', () => {
        const base: any = {
            on: true,
            inputBoxTranslationTrigger: 'ctrl_enter',
            inputBoxTranslationTarget: 'en',
            inputBoxTranslationService: 'deeplx',
            model: {deeplx: 'model-a'},
            customModel: {deeplx: 'custom-a'},
            serviceRegion: {deeplx: 'cn', openai: 'global'},
            modelThinking: {deeplx: {'model-a': true}},
            requireApiKey: {
                'deeplx:model-a': true,
                'v2:["deeplx","model-a"]': true,
            },
            proxy: {deeplx: 'https://proxy-a'},
            token: {deeplx: 'token-a'},
            customHeaders: {deeplx: '{"x":"a"}'},
            customBody: {deeplx: '{"temperature":0}'},
            deeplx: 'https://deeplx-a',
        };
        const first = inputBoxTranslationConfigKey(base);
        expect(first).not.toBe(inputBoxTranslationConfigKey({...base, serviceRegion: {deeplx: 'sgp', openai: 'global'}}));
        expect(first).toBe(inputBoxTranslationConfigKey({...base, serviceRegion: {deeplx: 'cn', openai: 'cn'}}));
        expect(first).not.toBe(inputBoxTranslationConfigKey({...base, token: {deeplx: 'token-b'}}));
        expect(first).not.toBe(inputBoxTranslationConfigKey({...base, apiKeys: {deeplx: ['token-a', 'token-b']}}));
        expect(first).toBe(inputBoxTranslationConfigKey({...base, apiKeys: {openai: ['other-key']}}));
        expect(first).not.toBe(inputBoxTranslationConfigKey({...base, apiKeyRotationEnabled: {deeplx: true}}));
        expect(first).not.toBe(inputBoxTranslationConfigKey({...base, secret: {deeplx: 'secret'}}));
        expect(inputBoxTranslationConfigKey({...base, inputBoxTranslationService: 'freeTranslation'})).not.toBe(inputBoxTranslationConfigKey({...base, inputBoxTranslationService: 'freeTranslation', freeTranslationMode: 'race'}));
        expect(first).not.toBe(inputBoxTranslationConfigKey({...base, inputBoxTranslationService: 'newapi', newApiUrl: 'https://new-api'}));
        expect(first).not.toBe(inputBoxTranslationConfigKey({...base, inputBoxTranslationService: 'azureOpenai', azureOpenaiEndpoint: 'https://azure'}));
        expect(first).not.toBe(inputBoxTranslationConfigKey({...base, inputBoxTranslationService: 'youdao', youdaoAppKey: 'app', youdaoAppSecret: 'secret'}));
        expect(first).not.toBe(inputBoxTranslationConfigKey({...base, inputBoxTranslationService: 'tencent', tencentSecretId: 'id', tencentSecretKey: 'secret'}));
        expect(first).not.toBe(inputBoxTranslationConfigKey({...base, inputBoxTranslationService: 'deepL', deeplApiPlan: 'pro'}));
        expect(first).not.toBe(inputBoxTranslationConfigKey({...base, inputBoxTranslationService: 'freeTranslation', freeTranslationOrder: ['youdao']}));
        expect(first).not.toBe(inputBoxTranslationConfigKey({...base, customOpenAIProviders: [{id: 'deeplx', endpoint: 'https://custom'}]}));
        expect(inputBoxTranslationConfigKey({...base, customOpenAIProviders: 'invalid'})).toContain('deeplx');
    });

    it('覆盖选中 provider 的直接连接分支', () => {
        const base: any = {
            on: true,
            inputBoxTranslationTrigger: 'ctrl_enter',
            inputBoxTranslationTarget: 'en',
            inputBoxTranslationService: 'microsoft',
        };
        for (const [service, extra] of [
            ['custom', {custom: 'https://custom'}],
            ['newapi', {newApiUrl: 'https://newapi'}],
            ['azureOpenai', {azureOpenaiEndpoint: 'https://azure'}],
            ['deeplx', {deeplx: 'https://deeplx'}],
            ['myMemory', {myMemoryEmail: 'user@example.com'}],
            ['youdao', {youdaoAppKey: 'app', youdaoAppSecret: 'secret'}],
            ['tencent', {tencentSecretId: 'id', tencentSecretKey: 'secret'}],
            ['huanYuan', {tencentSecretId: 'id', tencentSecretKey: 'secret'}],
            ['huanYuanTranslation', {tencentSecretId: 'id', tencentSecretKey: 'secret'}],
            ['deepL', {deeplApiPlan: 'pro'}],
            ['freeTranslation', {freeTranslationOrder: ['youdao']}],
            ['minimax', {minimaxBillingPlan: 'token-plan', minimaxRegion: 'global'}],
            ['mimo', {mimoBillingPlan: 'token-plan', mimoRegion: 'sgp'}],
            ['deepseek', {deepseekApiType: 'responses'}],
        ] as const) {
            expect(inputBoxTranslationConfigKey({...base, inputBoxTranslationService: service, ...extra})).not.toBe(
                inputBoxTranslationConfigKey(base),
            );
        }
    });

    it('原生控件同步写回，编辑宿主交给原生编辑路径且不直接改写子结构', async () => {
        const input = fakeElement('input');
        await expect(setInputBoxText(input, 'translated')).resolves.toBe(true);
        expect(input.value).toBe('translated');
        expect(input.dispatchEvent).toHaveBeenCalledTimes(1);
        expect(input.dispatchEvent.mock.calls[0][0].type).toBe('input');

        let nativeSetterCalls = 0;
        const controlled = fakeElement('input');
        delete controlled.value;
        controlled._value = 'old';
        Object.setPrototypeOf(controlled, {
            get value() { return controlled._value; },
            set value(value: string) { nativeSetterCalls += 1; controlled._value = value; },
        });
        await setInputBoxText(controlled, 'native-set');
        expect(nativeSetterCalls).toBe(1);
        expect(controlled.value).toBe('native-set');

        const password = fakeElement('input');
        password.type = 'password';
        password.value = 'Secret42';
        await expect(setInputBoxText(password, '不应覆盖')).resolves.toBe(false);
        expect(password.value).toBe('Secret42');
        expect(password.dispatchEvent).not.toHaveBeenCalled();

        const inlineWidget = {id: 'mention'};
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = '保留富文本草稿';
        rich.children.push(inlineWidget);
        editable.replaceEditableText.mockImplementationOnce(async (_element: unknown, _text: string, isCurrent: () => boolean) => (
            isCurrent() ? 'replaced' : 'stale'
        ));
        await expect(setInputBoxText(rich, '译文')).resolves.toBe(true);
        expect(editable.replaceEditableText).toHaveBeenLastCalledWith(rich, '译文', expect.any(Function), 'all', '', undefined);
        expect(rich.innerText).toBe('保留富文本草稿');
        expect(rich.children).toEqual([inlineWidget]);
        expect(rich.dispatchEvent).not.toHaveBeenCalled();

        const plaintext = fakeElement('div', {contenteditable: 'plaintext-only'});
        editable.replaceEditableText.mockResolvedValueOnce('unsupported');
        await expect(setInputBoxText(plaintext, '正文')).resolves.toBe(false);

        const plain = fakeElement('div');
        await expect(setInputBoxText(plain, 'skip')).resolves.toBe(false);
        expect(plain.innerText).toBe('');
        expect(editable.replaceEditableText).toHaveBeenCalledTimes(2);
    });

    it.each(['append', 'prepend'] as const)('双语输出 %s 保留原文的首尾空白和段落，恢复后可以再次翻译', async mode => {
        const harness = mountHarness({config: {inputBoxTranslationOutputMode: mode}});
        const input = fakeElement('textarea');
        const original = '  中文原文。\n第二段。  ';
        input.value = original;
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(harness.sendMessage).toHaveBeenCalledWith({type: 'inputBoxTranslation', text: original, targetLang: 'zh', clientRequestId: expect.any(String), requestTimeoutMs: 45_000});
        expect(input.value).toBe(mode === 'append' ? `${original}\n你好` : `你好\n${original}`);
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
        expect(input.value).toBe(mode === 'append' ? `${original}\n你好` : `你好\n${original}`);
        const button = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'restore');
        await button.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await Promise.resolve();
        expect(input.value).toBe(original);
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(input.value).toBe(mode === 'append' ? `${original}\n你好` : `你好\n${original}`);
    });

    it('双语追加的富文本只向末尾插入译文，单行控件用单空格优雅拼接译文', async () => {
        const harness = mountHarness({config: {inputBoxTranslationOutputMode: 'append'}});
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = '原文';
        harness.fakeDocument.activeElement = rich;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(editable.replaceEditableText).toHaveBeenCalledWith(rich, '\n你好', expect.any(Function), 'end', '', expect.any(AbortSignal));
        await expect(setInputBoxText(rich, '译文', () => true, 'prepend')).resolves.toBe(true);
        expect(editable.replaceEditableText).toHaveBeenLastCalledWith(rich, '译文\n', expect.any(Function), 'start', '', undefined);
        await expect(setInputBoxText(fakeElement('textarea'), '译文', () => true, 'prepend')).resolves.toBe(true);
        const input = fakeElement('input');
        input.value = '单行原文';
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(input.value).toBe('单行原文 你好');
        expect(harness.sendMessage).toHaveBeenCalledTimes(2);
        await expect(setInputBoxText(input, '译文', () => true, 'prepend')).resolves.toBe(true);
        expect(input.value).toBe('译文 单行原文 你好');
        await expect(setInputBoxText(fakeElement('textarea'), '译文', () => true, 'append')).resolves.toBe(true);
    });

    it('双语追加在用户继续编辑或切换输出方式后不写入迟到译文', async () => {
        let resolve!: (value: unknown) => void;
        let generation = 0;
        const harness = mountHarness({config: {inputBoxTranslationOutputMode: 'append'},
            generation: () => generation,
            sendMessage: () => new Promise(done => { resolve = done; })});
        const input = fakeElement('textarea');
        input.value = '原文';
        harness.fakeDocument.activeElement = input;
        const pending = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
        const originalKey = inputBoxTranslationConfigKey(harness.config);
        harness.config.inputBoxTranslationOutputMode = 'replace';
        expect(inputBoxTranslationConfigKey(harness.config)).not.toBe(originalKey);
        generation += 1;
        input.value = '后来编辑的内容';
        resolve({success: true, translatedText: 'late'});
        await pending;
        expect(input.value).toBe('后来编辑的内容');
    });

    it('成功提示的恢复按钮只接受可信点击，并可恢复未编辑的原文', async () => {
        const harness = mountHarness();
        const input = fakeElement('input');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));

        const tooltip = harness.tooltipRecords.at(-1).ui.mounted;
        const restoreButton = findTooltipButton(tooltip, 'restore');
        const restore = restoreButton.listeners.get('click')[0];
        restore({isTrusted: false, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        expect(input.value).toBe('你好');
        restore({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        expect(input.value).toBe('Hello');

        let siteDisabled = false;
        const blocked = mountHarness({isSiteDisabled: () => siteDisabled});
        const blockedInput = fakeElement('input');
        blockedInput.value = 'Hello';
        blocked.fakeDocument.activeElement = blockedInput;
        await blocked.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const blockedButton = findTooltipButton(blocked.tooltipRecords.at(-1).ui.mounted, 'restore');
        siteDisabled = true;
        blockedButton.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        expect(blockedInput.value).toBe('你好');
    });

    it('Ctrl+Enter 触发 background 翻译，复用单个 closed Shadow DOM tooltip 并写回当前快照', async () => {
        const {fakeDocument, sendMessage, tooltipRecords} = mountHarness();
        const input = fakeElement('textarea');
        input.value = 'Hello';
        fakeDocument.activeElement = input;
        const event = trustedKey({key: 'Enter', ctrlKey: true});

        await fakeDocument.emit('keydown', event);

        expect(event.preventDefault).toHaveBeenCalledOnce();
        expect(sendMessage).toHaveBeenCalledWith({
            type: 'inputBoxTranslation',
            clientRequestId: expect.any(String),
            text: 'Hello',
            targetLang: 'zh',
            requestTimeoutMs: 45_000,
        });
        expect(input.value).toBe('你好');
        expect(tooltipRecords.map(record => record.options.mode)).toEqual(['closed']);
        expect(tooltipRecords.at(-1).ui.shadowHost.setAttribute).toHaveBeenCalledWith('data-fluent-read-ui', 'input-tooltip');
    });

    it.each([
        ['password', (element: any) => { element.type = 'password'; }],
        ['readonly', (element: any) => { element.readOnly = true; }],
        ['disabled fieldset', (element: any) => { element.matches = (selector: string) => selector === ':disabled'; }],
    ])('请求启动后变为 %s 时，即使提示仍在创建也不写回', async (_label, mutate) => {
        let releaseTooltip!: () => void;
        const tooltipBarrier = new Promise<void>((resolve) => { releaseTooltip = resolve; });
        const records: any[] = [];
        const baseFactory = createUiFactory(records);
        const createUi = vi.fn(async (context: unknown, options: unknown) => {
            await tooltipBarrier;
            return baseFactory(context, options);
        });
        const {fakeDocument, sendMessage} = mountHarness({createUi});
        const input = fakeElement('input');
        input.value = 'Secret42';
        fakeDocument.activeElement = input;

        const pending = fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await Promise.resolve();
        mutate(input);
        releaseTooltip();
        await pending;

        expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({type: 'inputBoxTranslation'}));
        expect(input.value).toBe('Secret42');
    });

    it('provider 返回前控件变成密码框时拒绝写回迟到译文', async () => {
        let resolveTranslation!: (value: unknown) => void;
        const {fakeDocument, sendMessage} = mountHarness({
            sendMessage: () => new Promise(resolve => { resolveTranslation = resolve; }),
        });
        const input = fakeElement('input');
        input.value = 'Public draft';
        fakeDocument.activeElement = input;

        const pending = fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
        input.type = 'password';
        resolveTranslation({success: true, translatedText: '不应覆盖'});
        await pending;

        expect(input.value).toBe('Public draft');
    });

    it.each(['aria-disabled', 'aria-readonly'])('控件请求期间变为 %s 时拒绝迟到译文，解除后可重新翻译', async name => {
        let release!: (value: unknown) => void;
        const {fakeDocument, sendMessage} = mountHarness({sendMessage: () => new Promise(resolve => {release = resolve;})});
        const input = fakeElement('textarea');
        input.value = 'Public draft';
        fakeDocument.activeElement = input;
        const pending = fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
        input.getAttribute.mockImplementation((attribute: string) => attribute === name ? 'true' : null);
        release({success: true, translatedText: '不应覆盖'});
        await pending;
        expect(input.value).toBe('Public draft');
        input.getAttribute.mockReturnValue(null);
        const next = fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
        release({success: true, translatedText: '新的译文'});
        await next;
        expect(input.value).toBe('新的译文');
    });

    it.each(['textarea', 'div'])('请求期间祖先禁用 %s 时拒绝写回迟到译文', async tag => {
        let release!: (value: unknown) => void;
        const {fakeDocument, sendMessage} = mountHarness({sendMessage: () => new Promise(resolve => {release = resolve;})});
        const input = fakeElement(tag, tag === 'div' ? {contenteditable: 'true'} : {});
        input.value = 'Public draft'; input.innerText = 'Public draft'; input.textContent = 'Public draft';
        let disabled = false;
        input.closest.mockImplementation((selector: string) => selector.includes('aria-disabled') && disabled ? {} : null);
        fakeDocument.activeElement = input;
        const pending = fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
        disabled = true;
        release({success: true, translatedText: '不应覆盖'});
        await pending;
        expect(input.value).toBe('Public draft');
        expect(editable.replaceEditableText).not.toHaveBeenCalled();
    });

    it.each([
        ['ctrl_enter', [{key: 'Enter', code: 'Enter', ctrlKey: true}], 'Secret42'],
        ['triple_space', Array.from({length: 3}, () => ({key: ' ', code: 'Space'})), 'Secret42   '],
        ['triple_equal', Array.from({length: 3}, () => ({key: '=', code: 'Equal'})), 'Secret42==='],
        ['triple_dash', Array.from({length: 3}, () => ({key: '-', code: 'Minus'})), 'Secret42---'],
    ] as const)('开放 Shadow DOM 密码框不会被 %s 触发或发送', async (trigger, eventInputs, value) => {
        const {fakeDocument, sendMessage} = mountHarness({
            config: {inputBoxTranslationTrigger: trigger},
        });
        const password = fakeElement('input');
        password.type = 'password';
        password.value = value;
        const host = fakeElement('div');
        host.shadowRoot = {activeElement: password};
        fakeDocument.activeElement = host;
        const events = eventInputs.map((event) => trustedKey(event));

        for (const event of events) await fakeDocument.emit('keydown', event);

        expect(sendMessage).not.toHaveBeenCalled();
        expect(password.value).toBe(value);
        expect(events.every((event) => event.preventDefault.mock.calls.length === 0)).toBe(true);
    });

    it('三连击只在同一输入目标连续命中时触发，并只清理本次插入的触发符号', async () => {
        const {config, fakeDocument, sendMessage} = mountHarness({
            config: {inputBoxTranslationTrigger: 'triple_equal'},
        });
        const first = fakeElement('input');
        first.value = 'Hello';
        first.selectionStart = first.selectionEnd = first.value.length;
        const second = fakeElement('input');
        second.value = 'Other===';
        second.selectionStart = second.selectionEnd = second.value.length;

        fakeDocument.activeElement = first;
        await fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        fakeDocument.activeElement = second;
        await fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        second.value = 'Other====';
        second.selectionStart = second.selectionEnd = second.value.length;
        await fakeDocument.emit('input', {target: second});
        await fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        second.value = 'Other=====';
        second.selectionStart = second.selectionEnd = second.value.length;
        await fakeDocument.emit('input', {target: second});
        const third = trustedKey({key: '=', code: 'Equal'});
        await fakeDocument.emit('keydown', third);

        expect(config.inputBoxTranslationTrigger).toBe('triple_equal');
        expect(third.preventDefault).toHaveBeenCalledOnce();
        expect(sendMessage).toHaveBeenCalledOnce();
        expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({text: 'Other==='}));
    });

    it('编辑宿主无法读取折叠光标时保留宿主输入，并处理 Shadow retarget 事件', async () => {
        const harness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_equal'}});
        const plain = fakeElement('div', {contenteditable: 'plaintext-only'});
        harness.fakeDocument.activeElement = plain;
        const key = () => trustedKey({key: '=', code: 'Equal'});
        await harness.fakeDocument.emit('keydown', key());
        await harness.fakeDocument.emit('keydown', key());
        const third = key();
        await harness.fakeDocument.emit('keydown', third);
        expect(third.preventDefault).not.toHaveBeenCalled();
        expect(harness.sendMessage).not.toHaveBeenCalled();

        const input = fakeElement('input');
        input.value = 'Hello';
        input.selectionStart = input.selectionEnd = input.value.length;
        harness.fakeDocument.activeElement = input;
        const host = fakeElement('div');
        await harness.fakeDocument.emit('input', {
            target: host,
            composedPath: () => [input, host],
        });
        await harness.fakeDocument.emit('compositionstart', {});
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it.each(['replaced', 'unsupported', 'cancelled'] as const)('双语三连通过编辑器清理触发符，清理结果 %s 决定是否发送请求', async result => {
        const harness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_equal', inputBoxTranslationOutputMode: 'append'}});
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = '原文=';
        let caret = {text: rich.innerText, caret: 3};
        editable.readEditableCaretState.mockImplementation(() => caret);
        harness.fakeDocument.activeElement = rich;
        for (let i = 0; i < 2; i += 1) {
            await harness.fakeDocument.emit('keydown', trustedKey({key: '='}));
            rich.innerText += '=';
            caret = {text: rich.innerText, caret: rich.innerText.length};
            await harness.fakeDocument.emit('input', {target: rich});
        }
        editable.replaceEditableText.mockImplementationOnce(async (_element, text, isCurrent, mode, symbol) => {
            expect(mode).toBe('trigger'); expect(symbol).toBe('='); expect(text).toBe('');
            expect(isCurrent()).toBe(true);
            rich.innerText = '用户后来编辑';
            expect(isCurrent()).toBe(false);
            rich.innerText = result === 'replaced' ? '原文=' : '原文===';
            if (result === 'cancelled') {
                await harness.fakeDocument.emit('keydown', trustedKey({key: 'Escape'}));
                expect(isCurrent()).toBe(false);
                return 'stale';
            }
            return result;
        });
        await harness.fakeDocument.emit('keydown', trustedKey({key: '='}));
        if (result === 'replaced') {
            expect(harness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({text: '原文='}));
            expect(editable.replaceEditableText).toHaveBeenLastCalledWith(rich, '\n你好', expect.any(Function), 'end', '', expect.any(AbortSignal));
        } else expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it('多行控件的双语三连只清理本次符号并换行追加译文', async () => {
        const harness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_equal', inputBoxTranslationOutputMode: 'append'}});
        const input = fakeElement('textarea');
        input.value = '原文=';
        input.selectionStart = input.selectionEnd = input.value.length;
        harness.fakeDocument.activeElement = input;
        for (let i = 0; i < 2; i += 1) {
            await harness.fakeDocument.emit('keydown', trustedKey({key: '='}));
            input.value += '=';
            input.selectionStart = input.selectionEnd = input.value.length;
            await harness.fakeDocument.emit('input', {target: input});
        }
        await harness.fakeDocument.emit('keydown', trustedKey({key: '='}));
        expect(input.value).toBe('原文=\n你好');
    });

    it('富文本编辑器三连触发冻结首次插入前的可见原文，并阻止第三键传给页面', async () => {
        const harness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_space', uiLanguage: 'zh-CN'}});
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = 'Hello\u00A0world\n';
        let caret = {text: 'Hello world', caret: 11};
        editable.readEditableCaretState.mockImplementation(() => caret);
        harness.fakeDocument.activeElement = rich;
        const space = () => trustedKey({key: ' ', code: 'Space'});

        const first = space();
        await harness.fakeDocument.emit('keydown', first);
        rich.innerText = 'Hello world \n';
        caret = {text: 'Hello world ', caret: 12};
        await harness.fakeDocument.emit('input', {target: rich});
        await harness.fakeDocument.emit('selectionchange', {});
        await harness.fakeDocument.emit('keydown', space());
        rich.innerText = 'Hello world  \n';
        caret = {text: 'Hello world  ', caret: 13};
        await harness.fakeDocument.emit('input', {target: rich});
        const third = space();
        await harness.fakeDocument.emit('keydown', third);

        expect(first.preventDefault).not.toHaveBeenCalled();
        expect(third.preventDefault).toHaveBeenCalledOnce();
        expect(third.stopPropagation).toHaveBeenCalledOnce();
        expect(harness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({text: 'Hello world\n'}));
        expect(editable.replaceEditableText).toHaveBeenCalledWith(rich, '你好', expect.any(Function), 'all', '', expect.any(AbortSignal));
        const writeGuard = editable.replaceEditableText.mock.calls.at(-1)![2] as () => boolean;
        expect(writeGuard()).toBe(true);

        const tooltip = harness.tooltipRecords.at(-1).ui.mounted;
        expect(findTooltipText(tooltip)).toContain('已翻译');
        const restore = findTooltipButton(tooltip, 'restore').listeners.get('click')[0];
        restore({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await vi.waitFor(() => expect(editable.replaceEditableText).toHaveBeenCalledTimes(3));
        expect(editable.replaceEditableText).toHaveBeenLastCalledWith(rich, 'Hello world\n', expect.any(Function), 'all', '', expect.any(AbortSignal));
        await vi.waitFor(() => expect(harness.tooltipRecords.at(-1).ui.remove).toHaveBeenCalled());
    });

    it('编辑宿主三连期间出现其他编辑、光标移动或切换目标时重新计数', async () => {
        const harness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_dash'}});
        const rich = fakeElement('div', {contenteditable: 'true'});
        const other = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = 'Draft';
        other.innerText = 'Other';
        let caret: {text: string; caret: number} | null = {text: 'Draft', caret: 5};
        editable.readEditableCaretState.mockImplementation(() => caret);
        harness.fakeDocument.activeElement = rich;
        const dash = () => trustedKey({key: '-', code: 'Minus'});

        // 第一次插入后用户把光标移回开头：selectionchange 立即作废序列。
        await harness.fakeDocument.emit('keydown', dash());
        caret = {text: 'Draft-', caret: 0};
        await harness.fakeDocument.emit('selectionchange', {});
        await harness.fakeDocument.emit('keydown', dash());
        // 非触发符号的编辑通过 input 事件作废序列。
        caret = {text: '-Draftx-', caret: 8};
        await harness.fakeDocument.emit('input', {target: rich});
        await harness.fakeDocument.emit('keydown', dash());
        // 切换到另一个编辑宿主后从头计数。
        caret = {text: '-Draftx--', caret: 9};
        harness.fakeDocument.activeElement = other;
        await harness.fakeDocument.emit('keydown', dash());
        // 宿主没有按默认行为插入触发符号时不能继续累计。
        await harness.fakeDocument.emit('keydown', dash());
        caret = null;
        const unreadable = dash();
        await harness.fakeDocument.emit('keydown', unreadable);
        // 从原生控件序列切到编辑宿主时同样重新计数。
        const input = fakeElement('input');
        input.value = 'Input';
        input.selectionStart = input.selectionEnd = 5;
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', dash());
        caret = {text: 'Other', caret: 5};
        harness.fakeDocument.activeElement = other;
        await harness.fakeDocument.emit('keydown', dash());
        caret = {text: 'Other-', caret: 6};
        harness.config.inputBoxTranslationTrigger = 'triple_equal';
        await harness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));

        expect(unreadable.preventDefault).not.toHaveBeenCalled();
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it('编辑宿主写回失败时提示无法写入，请求已失效时只清理视觉状态', async () => {
        vi.useFakeTimers();
        const unsupported = mountHarness({config: {animations: true, uiLanguage: 'zh-CN'}});
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = 'Hello';
        unsupported.fakeDocument.activeElement = rich;
        editable.replaceEditableText.mockResolvedValueOnce('unsupported');
        await unsupported.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const errorTooltip = unsupported.tooltipRecords.at(-1);
        expect(errorTooltip.ui.mounted.children[1].value).toBe('你好');
        expect(errorTooltip.ui.mounted.children[1].readOnly).toBe(true);
        expect(errorTooltip.ui.mounted.children[2].className).toBe('fluent-input-actions');
        const tooltipCssSource = readFileSync(
            resolve(process.cwd(), 'src/features/input-translation/content/tooltip.css'),
            'utf8',
        );
        expect(tooltipCssSource).toContain('.fluent-input-tooltip.has-actions');
        expect(tooltipCssSource).toContain('pointer-events: auto');
        expect(tooltipCssSource).toContain('.fluent-input-btn:focus-visible');
        expect(tooltipCssSource).toContain('color-scheme: dark');
        expect(tooltipCssSource).toContain('.fluent-input-tooltip.has-preview .fluent-input-actions');
        expect(errorTooltip.ui.mounted.className).toContain('has-actions');
        expect(errorTooltip.ui.mounted.className).toContain('has-preview');
        expect(findTooltipText(errorTooltip.ui.mounted)).toContain('当前编辑器限制自动写入，请复制译文粘贴');
        expect(rich.classList.values.has('fluent-input-error')).toBe(true);
        await vi.runAllTimersAsync();
        expect(errorTooltip.ui.remove).not.toHaveBeenCalled();
        const close = findTooltipButton(errorTooltip.ui.mounted, 'close');
        close.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await vi.runAllTimersAsync();
        expect(errorTooltip.ui.remove).toHaveBeenCalled();
        expect(rich.classList.values.has('fluent-input-error')).toBe(false);

        const stale = mountHarness();
        const staleRich = fakeElement('div', {contenteditable: 'true'});
        staleRich.innerText = 'Hello';
        stale.fakeDocument.activeElement = staleRich;
        editable.replaceEditableText.mockImplementationOnce(async () => {
            stale.controller.abort();
            return 'stale';
        });
        await stale.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(stale.tooltipRecords).toHaveLength(1);
        expect(staleRich.classList.values.has('fluent-input-translating')).toBe(false);
    });

    it('恢复原文写回未完成时保留成功提示', async () => {
        const harness = mountHarness();
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = 'Hello';
        harness.fakeDocument.activeElement = rich;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const record = harness.tooltipRecords.at(-1);
        editable.replaceEditableText.mockResolvedValueOnce('stale');

        findTooltipButton(record.ui.mounted, 'restore').listeners.get('click')[0]({
            isTrusted: true,
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
        });
        await vi.waitFor(() => expect(editable.replaceEditableText).toHaveBeenCalledTimes(2));
        await Promise.resolve();

        expect(record.ui.remove).not.toHaveBeenCalled();
    });

    it('Ctrl+Enter 与取消用的 Escape 被消费后不再传给页面快捷键', async () => {
        let resolveMessage: (value: unknown) => void = () => undefined;
        const harness = mountHarness({sendMessage: () => new Promise(resolve => { resolveMessage = resolve; })});
        const input = fakeElement('textarea');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;
        const enter = trustedKey({key: 'Enter', ctrlKey: true});
        const running = harness.fakeDocument.emit('keydown', enter);
        await vi.waitFor(() => expect(harness.sendMessage).toHaveBeenCalledOnce());
        const escape = trustedKey({key: 'Escape'});
        await harness.fakeDocument.emit('keydown', escape);
        resolveMessage({success: true, translatedText: '你好'});
        await running;

        expect(enter.stopPropagation).toHaveBeenCalledOnce();
        expect(escape.stopPropagation).toHaveBeenCalledOnce();
        expect(input.value).toBe('Hello');
    });

    it('三连击期间选区改变会重置序列', async () => {
        const harness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_equal'}});
        const input = fakeElement('input');
        input.value = 'Hello';
        input.selectionStart = input.selectionEnd = input.value.length;
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        input.selectionStart = input.selectionEnd = 0;
        await harness.fakeDocument.emit('selectionchange', {});
        input.value = 'Hello=';
        input.selectionStart = input.selectionEnd = input.value.length;
        await harness.fakeDocument.emit('input', {target: input});
        const next = trustedKey({key: '=', code: 'Equal'});
        await harness.fakeDocument.emit('keydown', next);
        expect(next.preventDefault).not.toHaveBeenCalled();
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it('无活动输入目标的编辑事件和空触发序列会安全忽略', async () => {
        const harness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_equal'}});
        harness.fakeDocument.activeElement = fakeElement('div');
        await harness.fakeDocument.emit('selectionchange', {});
        await harness.fakeDocument.emit('input', {target: fakeElement('div')});
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it('选区值与光标都稳定时 selectionchange 保留当前三连序列', async () => {
        const harness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_equal'}});
        const input = fakeElement('input');
        input.value = 'Hello';
        input.selectionStart = input.selectionEnd = input.value.length;
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        input.value = 'Hello=';
        input.selectionStart = input.selectionEnd = input.value.length;
        await harness.fakeDocument.emit('selectionchange', {});
        const next = trustedKey({key: '=', code: 'Equal'});
        await harness.fakeDocument.emit('keydown', next);
        expect(next.preventDefault).not.toHaveBeenCalled();
    });

    it('选区值稳定但光标移动时也会重置三连序列', async () => {
        const harness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_equal'}});
        const input = fakeElement('input');
        input.value = 'Hello';
        input.selectionStart = input.selectionEnd = input.value.length;
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        input.value = 'Hello=';
        input.selectionStart = input.selectionEnd = 0;
        await harness.fakeDocument.emit('input', {target: input});
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it('原生输入控件无法提供选区时不接管触发键', async () => {
        const harness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_equal'}});
        const input = fakeElement('input');
        input.value = 'Hello';
        input.selectionStart = null;
        input.selectionEnd = null;
        harness.fakeDocument.activeElement = input;
        const event = trustedKey({key: '=', code: 'Equal'});
        await harness.fakeDocument.emit('keydown', event);
        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it('tooltip 创建时把位置限制在视口内，并在底部空间不足时移到上方', async () => {
        const harness = mountHarness();
        (harness.fakeDocument as any).defaultView = {innerWidth: 100, innerHeight: 100};
        const input = fakeElement('input');
        input.value = 'Hello';
        input.getBoundingClientRect = vi.fn(() => ({left: -100, width: 20, top: 90, bottom: 100}));
        harness.fakeDocument.activeElement = input;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const tooltip = harness.tooltipRecords[0].ui.mounted;
        expect(tooltip.style.left).toBe('12px');
        expect(tooltip.style.top).toBe('34px');

        const noTop = fakeElement('input');
        noTop.value = 'World';
        noTop.getBoundingClientRect = vi.fn(() => ({left: 50, width: 20, bottom: 100}));
        harness.fakeDocument.activeElement = noTop;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(harness.tooltipRecords.at(-1).ui.mounted.style.top).toBe('12px');
    });

    it('未知但未禁用的输入触发配置不会执行任何翻译动作', async () => {
        const {fakeDocument, sendMessage} = mountHarness({
            config: {inputBoxTranslationTrigger: 'manual-only'},
        });
        const input = fakeElement('input');
        input.value = 'Hello';
        fakeDocument.activeElement = input;

        await fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));

        expect(sendMessage).not.toHaveBeenCalled();
        expect(input.value).toBe('Hello');
    });

    it('空输入或清理触发符号后为空时不会请求 background', async () => {
        const empty = mountHarness();
        const emptyInput = fakeElement('input');
        emptyInput.value = '   ';
        empty.fakeDocument.activeElement = emptyInput;
        await empty.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(empty.sendMessage).not.toHaveBeenCalled();

        const trulyEmpty = mountHarness();
        const trulyEmptyInput = fakeElement('input');
        trulyEmptyInput.value = '';
        trulyEmpty.fakeDocument.activeElement = trulyEmptyInput;
        await trulyEmpty.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(trulyEmpty.sendMessage).not.toHaveBeenCalled();

        const symbolsOnly = mountHarness({config: {inputBoxTranslationTrigger: 'triple_dash'}});
        const symbolInput = fakeElement('input');
        symbolInput.value = '---';
        symbolsOnly.fakeDocument.activeElement = symbolInput;
        await symbolsOnly.fakeDocument.emit('keydown', trustedKey({key: '-', code: 'Minus'}));
        await symbolsOnly.fakeDocument.emit('keydown', trustedKey({key: '-', code: 'Minus'}));
        await symbolsOnly.fakeDocument.emit('keydown', trustedKey({key: '-', code: 'Minus'}));
        expect(symbolsOnly.sendMessage).not.toHaveBeenCalled();
    });

    it('禁用、站点禁用、非可信事件、非输入目标和重复三连击不会请求翻译', async () => {
        const disabled = mountHarness({config: {inputBoxTranslationTrigger: 'disabled'}});
        disabled.fakeDocument.activeElement = fakeElement('input');
        await disabled.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(disabled.sendMessage).not.toHaveBeenCalled();

        const siteDisabled = mountHarness({isSiteDisabled: () => true});
        siteDisabled.fakeDocument.activeElement = fakeElement('input');
        await siteDisabled.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(siteDisabled.sendMessage).not.toHaveBeenCalled();

        const inactive = mountHarness();
        inactive.fakeDocument.activeElement = fakeElement('div');
        await inactive.fakeDocument.emit('keydown', {...trustedKey({key: 'Enter', ctrlKey: true}), isTrusted: false});
        await inactive.fakeDocument.emit('keydown', trustedKey({key: 'Escape'}));
        await inactive.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(inactive.sendMessage).not.toHaveBeenCalled();

        const repeated = mountHarness({config: {inputBoxTranslationTrigger: 'triple_space'}});
        repeated.fakeDocument.activeElement = fakeElement('input');
        await repeated.fakeDocument.emit('keydown', trustedKey({key: ' ', code: 'Space', repeat: true}));
        expect(repeated.sendMessage).not.toHaveBeenCalled();
    });

    it('用户编辑、配置 generation 变化或 abort 后，异步结果不能覆盖输入框', async () => {
        let resolveMessage: (value: unknown) => void = () => undefined;
        let generation = 0;
        const pending = new Promise(resolve => { resolveMessage = resolve; });
        const {fakeDocument, controller} = mountHarness({
            generation: () => generation,
            sendMessage: () => pending,
        });
        const input = fakeElement('input');
        input.value = 'Hello';
        fakeDocument.activeElement = input;

        const running = fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        input.value = 'Hello edited';
        generation = 1;
        controller.abort();
        resolveMessage({success: true, translatedText: '你好'});
        await running;

        expect(input.value).toBe('Hello edited');
        expect(input.classList.values.has('fluent-input-translating')).toBe(false);
    });

    it('用户编辑后改回原文，旧请求仍不能覆盖当前输入', async () => {
        let resolveMessage: (value: unknown) => void = () => undefined;
        const pending = new Promise(resolve => { resolveMessage = resolve; });
        const harness = mountHarness({sendMessage: () => pending});
        const input = fakeElement('input');
        input.value = 'Hello';
        input.selectionStart = input.selectionEnd = input.value.length;
        harness.fakeDocument.activeElement = input;

        const running = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(harness.sendMessage).toHaveBeenCalledOnce());
        input.value = 'Changed';
        await harness.fakeDocument.emit('input', {target: input});
        input.value = 'Hello';
        await harness.fakeDocument.emit('input', {target: input});
        resolveMessage({success: true, translatedText: '你好'});
        await running;

        expect(input.value).toBe('Hello');
    });

    it('Escape 会取消进行中的请求并保留用户输入', async () => {
        let resolveMessage: (value: unknown) => void = () => undefined;
        const pending = new Promise(resolve => { resolveMessage = resolve; });
        const harness = mountHarness({sendMessage: () => pending});
        const input = fakeElement('input');
        input.value = 'Hello';
        input.selectionStart = input.selectionEnd = input.value.length;
        harness.fakeDocument.activeElement = input;

        const running = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(harness.sendMessage).toHaveBeenCalledOnce());
        const escape = trustedKey({key: 'Escape'});
        await harness.fakeDocument.emit('keydown', escape);
        resolveMessage({success: true, translatedText: '你好'});
        await running;

        expect(escape.preventDefault).toHaveBeenCalledOnce();
        expect(input.value).toBe('Hello');
    });

    it('翻译期间仅因失焦产生的同值 change 不会取消请求', async () => {
        let resolveMessage: (value: unknown) => void = () => undefined;
        const pending = new Promise(resolve => { resolveMessage = resolve; });
        const harness = mountHarness({sendMessage: () => pending});
        const input = fakeElement('input');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;

        const running = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(harness.sendMessage).toHaveBeenCalledOnce());
        await harness.fakeDocument.emit('change', {target: input});
        resolveMessage({success: true, translatedText: '你好'});
        await running;

        expect(input.value).toBe('你好');
    });

    it('compositionstart 会取消进行中的请求，即使组合事件尚未改写文本', async () => {
        let resolveMessage: (value: unknown) => void = () => undefined;
        const pending = new Promise(resolve => { resolveMessage = resolve; });
        const harness = mountHarness({sendMessage: () => pending});
        const input = fakeElement('input');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;
        const running = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(harness.sendMessage).toHaveBeenCalledOnce());
        await harness.fakeDocument.emit('compositionstart', {target: input});
        resolveMessage({success: true, translatedText: '你好'});
        await running;
        expect(input.value).toBe('Hello');
    });

    it('翻译成功返回前输入已变化时，成功结果不会写回', async () => {
        const harness = mountHarness({
            sendMessage: async () => {
                (harness.fakeDocument.activeElement as any).value = 'Changed';
                return {success: true, translatedText: '你好'};
            },
        });
        const input = fakeElement('input');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;

        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));

        expect(input.value).toBe('Changed');
        expect(input.classList.values.has('fluent-input-translating')).toBe(false);
    });

    it('翻译成功返回前站点被禁用时，成功结果不会写回', async () => {
        let disabled = false;
        const harness = mountHarness({
            isSiteDisabled: () => disabled,
            sendMessage: async () => {
                disabled = true;
                return {success: true, translatedText: '你好'};
            },
        });
        const input = fakeElement('input');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;

        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));

        expect(input.value).toBe('Hello');
        expect(input.classList.values.has('fluent-input-translating')).toBe(false);
    });

    it('旧请求返回时不能清理新请求拥有的视觉状态', async () => {
        let resolveFirst: (value: unknown) => void = () => undefined;
        const first = new Promise(resolve => { resolveFirst = resolve; });
        const sendMessage = vi.fn()
            .mockReturnValueOnce(first)
            .mockResolvedValueOnce({success: true, translatedText: '第二次'});
        const harness = mountHarness({
            sendMessage,
        });
        const input = fakeElement('input');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;

        const firstRun = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        while (sendMessage.mock.calls.length === 0) await Promise.resolve();
        input.value = 'Changed draft';
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        resolveFirst({success: true, translatedText: '第一次'});
        await firstRun;

        expect(input.value).toBe('第二次');
    });

    it('tooltip 创建后若 signal 已失效，则移除临时 UI 并拒绝继续请求', async () => {
        let resolveUi: (value: any) => void = () => undefined;
        const tooltipRecords: any[] = [];
        const createUi = vi.fn((_ctx: unknown, options: any) => new Promise(resolve => {
            const ui = {
                shadowHost: fakeElement('div'),
                mounted: null,
                remove: vi.fn(),
                mount: vi.fn(),
            };
            tooltipRecords.push({options, ui});
            resolveUi = () => resolve(ui);
        }));
        const harness = mountHarness({createUi});
        const input = fakeElement('input');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;

        const running = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        harness.controller.abort();
        resolveUi(undefined);
        await running;

        expect(tooltipRecords[0].ui.remove).toHaveBeenCalledOnce();
        expect(harness.sendMessage.mock.calls.some(([message]) => message.type === 'inputBoxTranslation')).toBe(false);
    });

    it('翻译返回相同文本或失败时不写回，并显示错误提示', async () => {
        const sameText = mountHarness({
            sendMessage: async () => ({success: true, translatedText: 'Hello'}),
        });
        const sameInput = fakeElement('input');
        sameInput.value = 'Hello';
        sameText.fakeDocument.activeElement = sameInput;
        await sameText.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(sameInput.value).toBe('Hello');

        const failed = mountHarness({
            sendMessage: async () => ({success: false, error: 'bad gateway'}),
        });
        const failedInput = fakeElement('input');
        failedInput.value = 'Hello';
        failed.fakeDocument.activeElement = failedInput;
        await failed.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(failedInput.value).toBe('Hello');
        expect(failed.logger.error).toHaveBeenCalledWith('输入框翻译失败:', expect.any(Error));

        const defaultFailure = mountHarness({
            sendMessage: async () => undefined,
        });
        const defaultFailedInput = fakeElement('input');
        defaultFailedInput.value = 'Hello';
        defaultFailure.fakeDocument.activeElement = defaultFailedInput;
        await defaultFailure.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(defaultFailure.logger.error).toHaveBeenCalledWith('输入框翻译失败:', expect.any(Error));

        const emptySuccess = mountHarness({
            sendMessage: async () => ({success: true}),
        });
        const emptySuccessInput = fakeElement('input');
        emptySuccessInput.value = 'Hello';
        emptySuccess.fakeDocument.activeElement = emptySuccessInput;
        await emptySuccess.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(emptySuccessInput.value).toBe('Hello');
    });

    it('翻译失败返回时若输入已经改变，只清理自己拥有的视觉状态', async () => {
        const harness = mountHarness({
            sendMessage: async () => {
                (harness.fakeDocument.activeElement as any).value = 'Changed';
                throw new Error('network failed');
            },
        });
        const input = fakeElement('input');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;

        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));

        expect(input.value).toBe('Changed');
        expect(harness.logger.error).not.toHaveBeenCalledWith('微软翻译失败:', expect.any(Error));
        expect(input.classList.values.has('fluent-input-translating')).toBe(false);
    });

    it('tooltip 创建异常不影响译文提交', async () => {
        const logger = {error: vi.fn()};
        const fallbackRecords: any[] = [];
        const fallbackCreateUi = createUiFactory(fallbackRecords);
        const harness = mountHarness({
            createUi: vi.fn()
                .mockRejectedValueOnce(new Error('shadow failed'))
                .mockImplementation(fallbackCreateUi),
        });
        const input = fakeElement('input');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;
        harness.logger.error = logger.error;

        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));

        expect(logger.error).toHaveBeenCalledWith('输入框翻译提示创建失败:', expect.any(Error));
        expect(input.value).toBe('你好');
    });

    it('外层异常发生后若请求已经失效，只清理视觉状态不显示降级提示', async () => {
        const harness = mountHarness({
            createUi: vi.fn(async () => {
                harness.controller.abort();
                throw new Error('shadow failed');
            }),
        });
        const input = fakeElement('input');
        input.value = 'Hello';
        harness.fakeDocument.activeElement = input;

        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));

        expect(harness.logger.error).not.toHaveBeenCalledWith('输入框翻译失败:', expect.any(Error));
        expect(input.classList.values.has('fluent-input-translating')).toBe(false);
    });

    it('invalidate 只清理当前请求拥有的样式和 tooltip', async () => {
        vi.useFakeTimers();
        const {fakeDocument, feature, tooltipRecords} = mountHarness({config: {animations: true}});
        const input = fakeElement('input');
        input.value = 'Hello';
        fakeDocument.activeElement = input;

        await fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        feature.invalidate();
        vi.advanceTimersByTime(1000);

        expect(input.classList.values.size).toBe(0);
        expect(tooltipRecords.length).toBeGreaterThan(0);
    });

    it('动画开启时成功状态会在所有权仍有效时自动清理', async () => {
        vi.useFakeTimers();
        const {fakeDocument} = mountHarness({config: {animations: true}});
        const input = fakeElement('input');
        input.value = 'Hello';
        fakeDocument.activeElement = input;

        await fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        vi.advanceTimersByTime(1000);

        expect(input.classList.remove).toHaveBeenCalledWith('fluent-input-success');
    });

    it('动画开启时错误状态会在所有权仍有效时自动清理', async () => {
        vi.useFakeTimers();
        const {fakeDocument} = mountHarness({
            config: {animations: true},
            sendMessage: async () => ({success: false, error: 'network failed'}),
        });
        const input = fakeElement('input');
        input.value = 'Hello';
        fakeDocument.activeElement = input;

        await fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        vi.advanceTimersByTime(600);

        expect(input.classList.remove).toHaveBeenCalledWith('fluent-input-error');
    });

    it.each(['textarea', 'editable'] as const)('未归属的 %s input/change 不采样当前编辑值', async kind => {
        vi.useFakeTimers();
        const harness = mountHarness();
        const input = kind === 'textarea' ? fakeElement('textarea') : fakeElement('div', {contenteditable: 'true'});
        const property = kind === 'textarea' ? 'value' : 'innerText';
        let text = '尚未触发翻译的编辑内容';
        const readText = vi.fn(() => text);
        Object.defineProperty(input, property, {configurable: true, get: readText, set(value: string) {text = value;}});
        harness.fakeDocument.activeElement = input;
        try {
            for (let i = 0; i < 100; i += 1) {
                await harness.fakeDocument.emit(i % 2 ? 'change' : 'input', {target: input});
            }
            expect(harness.sendMessage).not.toHaveBeenCalled();
            expect(harness.tooltipRecords).toEqual([]);
            expect(text).toBe('尚未触发翻译的编辑内容');
            expect(readText).not.toHaveBeenCalled();
        } finally {
            harness.controller.abort();
            await vi.runAllTimersAsync();
        }
    });

    it('当前请求和三连序列不采样无关编辑宿主，且保留各自提交', async () => {
        vi.useFakeTimers();
        let release!: (value: unknown) => void;
        const result = new Promise(resolve => {release = resolve;});
        const harness = mountHarness({sendMessage: () => result});
        const input = fakeElement('textarea');
        input.value = '当前请求原文';
        const other = fakeElement('div', {contenteditable: 'true'});
        const child = fakeElement('b');
        const host = fakeElement('section');
        const readText = vi.fn(() => '无关编辑宿主内容');
        Object.defineProperty(other, 'innerText', {configurable: true, get: readText});
        harness.fakeDocument.activeElement = input;
        const running = harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        try {
            await vi.waitFor(() => expect(harness.sendMessage).toHaveBeenCalledOnce());
            for (let i = 0; i < 100; i += 1) {
                await harness.fakeDocument.emit(i % 2 ? 'change' : 'input', i % 2
                    ? {target: host, composedPath: () => [child, other, host]}
                    : {target: other});
            }
            const pendingUnrelatedReads = readText.mock.calls.length;
            // 当前请求仍拥有原目标，但无有效输入目标的事件也须安全退出。
            harness.fakeDocument.activeElement = null;
            await harness.fakeDocument.emit('input', {target: fakeElement('div')});
            harness.fakeDocument.activeElement = input;
            release({success: true, translatedText: '你好'});
            await running;
            expect(harness.sendMessage).toHaveBeenCalledOnce();
            expect(harness.sendMessage).toHaveBeenCalledWith({type: 'inputBoxTranslation', text: '当前请求原文', targetLang: 'zh', clientRequestId: expect.stringMatching(/^input:[^\s]+$/u), requestTimeoutMs: 45_000});
            expect(input.value).toBe('你好');
            expect(findTooltipText(harness.tooltipRecords.at(-1).ui.mounted)).toContain('已翻译');

            harness.feature.invalidate();
            harness.config.inputBoxTranslationTrigger = 'triple_equal';
            input.value = '后续序列原文=';
            input.selectionStart = input.selectionEnd = input.value.length;
            readText.mockClear();
            await harness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
            input.value += '=';
            input.selectionStart = input.selectionEnd = input.value.length;
            await harness.fakeDocument.emit('input', {target: input});
            for (let i = 0; i < 100; i += 1) {
                await harness.fakeDocument.emit(i % 2 ? 'change' : 'input', {target: other});
            }
            const sequenceUnrelatedReads = readText.mock.calls.length;
            await harness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
            input.value += '=';
            input.selectionStart = input.selectionEnd = input.value.length;
            await harness.fakeDocument.emit('change', {target: input});
            const third = trustedKey({key: '=', code: 'Equal'});
            await harness.fakeDocument.emit('keydown', third);
            expect(third.preventDefault).toHaveBeenCalledOnce();
            expect(harness.sendMessage).toHaveBeenCalledTimes(2);
            expect(harness.sendMessage).toHaveBeenLastCalledWith({type: 'inputBoxTranslation', text: '后续序列原文=', targetLang: 'zh', clientRequestId: expect.stringMatching(/^input:[^\s]+$/u), requestTimeoutMs: 45_000});
            expect(harness.sendMessage.mock.calls[1][0].clientRequestId).not.toBe(harness.sendMessage.mock.calls[0][0].clientRequestId);
            expect(input.value).toBe('你好');
            expect(pendingUnrelatedReads).toBe(0);
            expect(sequenceUnrelatedReads).toBe(0);
        } finally {
            harness.controller.abort();
            release({success: true, translatedText: '迟到'});
            await vi.runAllTimersAsync();
            await running;
            await vi.runAllTimersAsync();
        }
    });

    it('跳过未归属采样后从最新原文建请求，完成后的恢复仍拒绝编辑 ABA', async () => {
        vi.useFakeTimers();
        const harness = mountHarness();
        const input = fakeElement('textarea');
        let text = '初始草稿';
        const readText = vi.fn(() => text);
        Object.defineProperty(input, 'value', {configurable: true, get: readText, set(value: string) {text = value;}});
        harness.fakeDocument.activeElement = input;
        try {
            text = '触发前的最新草稿';
            await harness.fakeDocument.emit('input', {target: input});
            const unownedReads = readText.mock.calls.length;
            await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
            expect(harness.sendMessage).toHaveBeenCalledOnce();
            expect(harness.sendMessage).toHaveBeenCalledWith({type: 'inputBoxTranslation', text: '触发前的最新草稿', targetLang: 'zh', clientRequestId: expect.stringMatching(/^input:[^\s]+$/u), requestTimeoutMs: 45_000});
            expect(text).toBe('你好');
            const restore = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'restore').listeners.get('click')[0];
            text = '完成后用户继续编辑';
            await harness.fakeDocument.emit('input', {target: fakeElement('span')});
            text = '你好';
            await harness.fakeDocument.emit('change', {target: input});
            restore({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
            await Promise.resolve();
            expect(text).toBe('你好');
            expect(harness.sendMessage).toHaveBeenCalledOnce();
            expect(unownedReads).toBe(0);
        } finally {
            harness.controller.abort();
            await vi.runAllTimersAsync();
        }
    });

    it.each([
        ['triple_equal', 'Equal', '=', '原文='],
        ['triple_equal', 'Equal', '＝', '原文＝'],
        ['triple_dash', 'Minus', '-', '原文-'],
        ['triple_dash', 'Minus', '－', '原文－'],
    ] as const)('中文输入法空闲下 %s (%s -> %s) 走 Process/229 直出路径可正常触发并只清理三次插入符号', async (trigger, code, inserted, initial) => {
        const harness = mountHarness({
            config: {inputBoxTranslationTrigger: trigger},
            sendMessage: async () => ({success: true, translatedText: 'Translated'}),
        });
        const textarea = fakeElement('textarea');
        textarea.value = initial;
        textarea.selectionStart = textarea.selectionEnd = initial.length;
        harness.fakeDocument.activeElement = textarea;

        for (let i = 0; i < 3; i += 1) {
            const down = trustedKey({key: 'Process', code, keyCode: 229, isComposing: false});
            await harness.fakeDocument.emit('keydown', down);
            expect(down.preventDefault).not.toHaveBeenCalled();
            textarea.value += inserted;
            textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
            await harness.fakeDocument.emit('input', {target: textarea});
        }

        expect(harness.sendMessage).toHaveBeenCalledOnce();
        expect(harness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({text: initial}));
        expect(textarea.value).toBe('Translated');
        harness.controller.abort();
    });

    it.each(['chrome', 'firefox'] as const)('中文输入法单符号组合提交（%s 事件顺序）在原生控件和富文本中都能触发并清理三个触发符', async browserOrder => {
        for (const kind of ['control', 'editable'] as const) {
            const harness = mountHarness({
                config: {inputBoxTranslationTrigger: 'triple_equal', inputBoxTranslationOutputMode: 'append'},
                sendMessage: async () => ({success: true, translatedText: 'Translated'}),
            });
            const el = kind === 'control' ? fakeElement('textarea') : fakeElement('div', {contenteditable: 'true'});
            el.value = el.innerText = '中文原文';
            el.selectionStart = el.selectionEnd = 4;
            let caret = {text: '中文原文', caret: 4};
            editable.readEditableCaretState.mockImplementation(() => caret);
            harness.fakeDocument.activeElement = el;

            for (let i = 0; i < 3; i += 1) {
                const down = trustedKey({key: 'Process', code: 'Equal', keyCode: 229, isComposing: false});
                await harness.fakeDocument.emit('keydown', down);
                expect(down.preventDefault).not.toHaveBeenCalled();
                await harness.fakeDocument.emit('compositionstart', {target: el});
                await harness.fakeDocument.emit('selectionchange', {});
                if (browserOrder === 'chrome') {
                    el.value += '＝';
                    el.innerText += '＝';
                    el.selectionStart = el.selectionEnd = el.value.length;
                    caret = {text: el.innerText, caret: el.innerText.length};
                    await harness.fakeDocument.emit('input', {target: el, isComposing: true});
                    await harness.fakeDocument.emit('compositionend', {target: el});
                } else {
                    await harness.fakeDocument.emit('compositionend', {target: el});
                    el.value += '＝';
                    el.innerText += '＝';
                    el.selectionStart = el.selectionEnd = el.value.length;
                    caret = {text: el.innerText, caret: el.innerText.length};
                    await harness.fakeDocument.emit('input', {target: el, isComposing: false});
                }
            }

            expect(harness.sendMessage).toHaveBeenCalledOnce();
            expect(harness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({text: '中文原文'}));
            if (kind === 'control') {
                expect(el.value).toBe('中文原文\nTranslated');
            } else {
                expect(editable.replaceEditableText).toHaveBeenNthCalledWith(
                    1,
                    el,
                    '',
                    expect.any(Function),
                    'trigger',
                    '＝＝＝',
                    expect.any(AbortSignal),
                );
                expect(editable.replaceEditableText).toHaveBeenNthCalledWith(
                    2,
                    el,
                    '\nTranslated',
                    expect.any(Function),
                    'end',
                    '',
                    expect.any(AbortSignal),
                );
            }
            harness.controller.abort();
            editable.replaceEditableText.mockClear();
        }
    });

    it('中文输入法正在拼音组字时连按 = 或 - 翻页不会触发翻译，结束组字后恢复可用', async () => {
        const harness = mountHarness({
            config: {inputBoxTranslationTrigger: 'triple_equal'},
            sendMessage: async () => ({success: true, translatedText: 'Translated'}),
        });
        const input = fakeElement('textarea');
        input.value = '你好';
        input.selectionStart = input.selectionEnd = 2;
        harness.fakeDocument.activeElement = input;

        // 先进入拼音组字
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'KeyN', keyCode: 229}));
        await harness.fakeDocument.emit('compositionstart', {target: input});
        // 组字期间用 = 翻页 3 次（即使某些浏览器 isComposing 为 false，也由 composingElement 拦截）
        for (let i = 0; i < 3; i += 1) {
            const pageKey = trustedKey({key: 'Process', code: 'Equal', keyCode: 229, isComposing: i === 0});
            await harness.fakeDocument.emit('keydown', pageKey);
            expect(pageKey.preventDefault).not.toHaveBeenCalled();
        }
        expect(harness.sendMessage).not.toHaveBeenCalled();

        // 组字结束上屏汉字
        input.value = '你好世界';
        input.selectionStart = input.selectionEnd = 4;
        await harness.fakeDocument.emit('input', {target: input, isComposing: true});
        await harness.fakeDocument.emit('compositionend', {target: input});
        expect(harness.sendMessage).not.toHaveBeenCalled();

        // 空闲后连按三次 =（空 code 的虚拟键盘/IME 过程键也可识别）
        for (let i = 0; i < 3; i += 1) {
            await harness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: '', keyCode: 229}));
            input.value += '=';
            input.selectionStart = input.selectionEnd = input.value.length;
            await harness.fakeDocument.emit('input', {target: input});
        }
        expect(harness.sendMessage).toHaveBeenCalledOnce();
        expect(harness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({text: '你好世界'}));
        harness.controller.abort();
    });

    it('IME 过程键未落地触发符、选区偏离、中途禁用或转入多键组字时会安全重置序列', async () => {
        let siteDisabled = false;
        const harness = mountHarness({
            config: {inputBoxTranslationTrigger: 'triple_dash'},
            isSiteDisabled: () => siteDisabled,
        });
        const input = fakeElement('textarea');
        input.value = '原文';
        input.selectionStart = input.selectionEnd = 2;
        harness.fakeDocument.activeElement = input;

        // 1) selectionchange 在 pending 期间：未变化和恰好插入单符号都保留，选区跳走则重置
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Minus', keyCode: 229}));
        await harness.fakeDocument.emit('selectionchange', {});
        input.value = '原文-';
        input.selectionStart = input.selectionEnd = 3;
        await harness.fakeDocument.emit('selectionchange', {});
        await harness.fakeDocument.emit('input', {target: input});

        // 切换目标或触发符不匹配时重置旧序列
        const other = fakeElement('textarea');
        other.value = '另一框';
        other.selectionStart = other.selectionEnd = 3;
        harness.fakeDocument.activeElement = other;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Minus', keyCode: 229}));
        other.selectionStart = other.selectionEnd = 0;
        await harness.fakeDocument.emit('selectionchange', {});
        expect(harness.sendMessage).not.toHaveBeenCalled();

        // 2) IME 提交了非触发符（例如 Shift+- 之外的破折号或汉字）时重置
        harness.fakeDocument.activeElement = input;
        input.value = '原文';
        input.selectionStart = input.selectionEnd = 2;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Minus', keyCode: 229}));
        input.value = '原文——';
        input.selectionStart = input.selectionEnd = 4;
        await harness.fakeDocument.emit('input', {target: input});
        expect(harness.sendMessage).not.toHaveBeenCalled();

        // 3) 站点在 keydown 与 input 之间被禁用时丢弃 pending
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Minus', keyCode: 229}));
        siteDisabled = true;
        input.value += '-';
        input.selectionStart = input.selectionEnd = input.value.length;
        await harness.fakeDocument.emit('input', {target: input});
        siteDisabled = false;
        expect(harness.sendMessage).not.toHaveBeenCalled();

        // 4) 选区不可用 / 编辑宿主光标不可用时忽略 IME 过程键
        const noSel = fakeElement('input');
        noSel.value = 'abc';
        noSel.selectionStart = null;
        noSel.selectionEnd = null;
        harness.fakeDocument.activeElement = noSel;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Minus', keyCode: 229}));

        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = '富文本';
        harness.fakeDocument.activeElement = rich;
        editable.readEditableCaretState.mockReturnValue(null);
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Minus', keyCode: 229}));

        // 5) 编辑宿主 pending 期间 selectionchange 覆盖未变与已插入状态
        let caret = {text: '富文本', caret: 3};
        editable.readEditableCaretState.mockImplementation(() => caret);
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Minus', keyCode: 229}));
        await harness.fakeDocument.emit('selectionchange', {});
        caret = {text: '富文本-', caret: 4};
        await harness.fakeDocument.emit('selectionchange', {});
        await harness.fakeDocument.emit('input', {target: rich});

        // 6) pending 进入组合后收到非触发键或第二个触发键时，转入 composingElement 直到 compositionend
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Minus', keyCode: 229}));
        await harness.fakeDocument.emit('compositionstart', {target: rich});
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'KeyA', keyCode: 229}));
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Minus', keyCode: 229}));
        await harness.fakeDocument.emit('compositionend', {target: rich});

        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Minus', keyCode: 229}));
        await harness.fakeDocument.emit('compositionstart', {target: rich});
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Minus', keyCode: 229}));
        await harness.fakeDocument.emit('compositionend', {target: rich});
        expect(harness.sendMessage).not.toHaveBeenCalled();

        // 7) 直接非 IME 全角输入混合半角触发（如 ＝ + =）也能正确清理
        harness.config.inputBoxTranslationTrigger = 'triple_equal';
        rich.innerText = '混合';
        caret = {text: '混合', caret: 2};
        await harness.fakeDocument.emit('keydown', trustedKey({key: '＝', code: 'Equal'}));
        rich.innerText = '混合＝';
        caret = {text: '混合＝', caret: 3};
        await harness.fakeDocument.emit('input', {target: rich});
        await harness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        rich.innerText = '混合＝=';
        caret = {text: '混合＝=', caret: 4};
        await harness.fakeDocument.emit('input', {target: rich});
        await harness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        expect(editable.replaceEditableText).toHaveBeenCalledWith(
            rich,
            '',
            expect.any(Function),
            'trigger',
            '＝=',
            expect.any(AbortSignal),
        );
        expect(harness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({text: '混合'}));
        harness.controller.abort();
    });

    it('原生控件写回优先 execCommand 保留撤销栈，支持局部选区、InputEvent 回退与异常保护', async () => {
        // 1) 已聚焦控件通过 execCommand('insertText') 写入保留原生撤销栈，不调用 focus 也不派发合成事件
        const undoTextarea = fakeElement('textarea');
        undoTextarea.value = 'Hello world!';
        undoTextarea.focus = vi.fn();
        undoTextarea.setSelectionRange = vi.fn((s: number, e: number) => {
            undoTextarea.selectionStart = s;
            undoTextarea.selectionEnd = e;
        });
        undoTextarea.ownerDocument = {
            activeElement: undoTextarea,
            execCommand: vi.fn((_cmd: string, _ui: boolean, text: string) => {
                undoTextarea.value = `${undoTextarea.value.slice(0, undoTextarea.selectionStart)}${text}${undoTextarea.value.slice(undoTextarea.selectionEnd)}`;
                return true;
            }),
        };
        await expect(setInputBoxText(undoTextarea, '世界', () => true, 'replace', undefined, {start: 6, end: 11})).resolves.toBe(true);
        expect(undoTextarea.value).toBe('Hello 世界!');
        expect(undoTextarea.focus).not.toHaveBeenCalled();
        expect(undoTextarea.ownerDocument.execCommand).toHaveBeenCalledWith('insertText', false, '世界');
        expect(undoTextarea.dispatchEvent).not.toHaveBeenCalled();

        // 1b) 失焦控件不走 execCommand 也不调用 focus / setSelectionRange，直接非聚焦写回以免抢夺用户焦点
        const blurredInput = fakeElement('input');
        const otherFocused = fakeElement('input');
        blurredInput.value = 'Hello';
        blurredInput.focus = vi.fn();
        blurredInput.setSelectionRange = vi.fn();
        blurredInput.ownerDocument = {
            activeElement: otherFocused,
            execCommand: vi.fn(() => true),
        };
        await expect(setInputBoxText(blurredInput, '第一行\n第二行')).resolves.toBe(true);
        expect(blurredInput.value).toBe('第一行 第二行');
        expect(blurredInput.focus).not.toHaveBeenCalled();
        expect(blurredInput.setSelectionRange).not.toHaveBeenCalled();
        expect(blurredInput.ownerDocument.execCommand).not.toHaveBeenCalled();
        expect(blurredInput.dispatchEvent).toHaveBeenCalledOnce();

        // 2) 已聚焦但 execCommand 返回 false 时回退 value setter + InputEvent('input')，不派发 change
        class MockInputEvent extends Event {
            inputType: string;
            data: string | null;
            constructor(type: string, init: {bubbles?: boolean; inputType?: string; data?: string | null} = {}) {
                super(type, init);
                this.inputType = init.inputType ?? '';
                this.data = init.data ?? null;
            }
        }
        const fallbackTextarea = fakeElement('textarea');
        fallbackTextarea.value = 'Prefix body suffix';
        fallbackTextarea.focus = vi.fn();
        fallbackTextarea.setSelectionRange = vi.fn();
        fallbackTextarea.ownerDocument = {
            activeElement: fallbackTextarea,
            execCommand: vi.fn(() => false),
            defaultView: {InputEvent: MockInputEvent},
        };
        await expect(setInputBoxText(fallbackTextarea, '正文', () => true, 'append', undefined, {start: 7, end: 11})).resolves.toBe(true);
        expect(fallbackTextarea.value).toBe('Prefix body\n正文 suffix');
        expect(fallbackTextarea.dispatchEvent).toHaveBeenCalledOnce();
        expect(fallbackTextarea.dispatchEvent.mock.calls[0][0]).toBeInstanceOf(MockInputEvent);
        expect(fallbackTextarea.dispatchEvent.mock.calls[0][0].inputType).toBe('insertReplacementText');

        // 3) 已聚焦时 execCommand 与 setSelectionRange 抛错均安全回退完成写回
        const throwingTextarea = fakeElement('textarea');
        throwingTextarea.value = 'Old';
        throwingTextarea.focus = vi.fn();
        throwingTextarea.setSelectionRange = vi.fn(() => { throw new Error('unsupported'); });
        throwingTextarea.ownerDocument = {
            activeElement: throwingTextarea,
            execCommand: vi.fn(() => { throw new Error('blocked'); }),
        };
        await expect(setInputBoxText(throwingTextarea, 'New')).resolves.toBe(true);
        expect(throwingTextarea.value).toBe('New');

        // 4) 纯机器组合配置指纹不包含 aiTimeout
        const mtCompositeKey1 = inputBoxTranslationConfigKey({
            on: true,
            inputBoxTranslationTrigger: 'ctrl_enter',
            inputBoxTranslationTarget: 'zh',
            inputBoxTranslationService: 'composite:mt',
            aiRequestTimeoutMs: 60_000,
            compositeTranslationProviders: [{id: 'composite:mt', name: 'MT', strategy: 'sequential', services: ['google', 'microsoft'], timeoutMs: 12_000}],
        });
        const mtCompositeKey2 = inputBoxTranslationConfigKey({
            on: true,
            inputBoxTranslationTrigger: 'ctrl_enter',
            inputBoxTranslationTarget: 'zh',
            inputBoxTranslationService: 'composite:mt',
            aiRequestTimeoutMs: 180_000,
            compositeTranslationProviders: [{id: 'composite:mt', name: 'MT', strategy: 'sequential', services: ['google', 'microsoft'], timeoutMs: 12_000}],
        });
        expect(mtCompositeKey1).toBe(mtCompositeKey2);
    });

    it('高亮选区翻译只替换选中文本保留签名与前后文，恢复原文精准还原选区', async () => {
        const harness = mountHarness({
            sendMessage: async () => ({success: true, translatedText: '你好'}),
        });
        const textarea = fakeElement('textarea');
        textarea.value = 'Hi, Hello!\n-- Signature';
        textarea.selectionStart = 4;
        textarea.selectionEnd = 9;
        harness.fakeDocument.activeElement = textarea;

        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(harness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({text: 'Hello'}));
        expect(textarea.value).toBe('Hi, 你好!\n-- Signature');

        const restoreBtn = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'restore');
        await restoreBtn.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await Promise.resolve();
        expect(textarea.value).toBe('Hi, Hello!\n-- Signature');

        // 仅选中空白字符时退回翻译全文
        textarea.value = '   Hello';
        textarea.selectionStart = 0;
        textarea.selectionEnd = 3;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(harness.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({text: '   Hello'}));
        harness.controller.abort();
    });

    it('准确分类后台超时/凭据/限流/网络/通用错误，无需翻译与空输入展示温和 info 提示且无红色抖动', async () => {
        expect(classifyInputTranslationErrorKey(new DOMException('timed out', 'TimeoutError'))).toBe('inputWriting.input.errorTimeout');
        expect(classifyInputTranslationErrorKey(new Error('Request timeout'))).toBe('inputWriting.input.errorTimeout');
        expect(classifyInputTranslationErrorKey(new Error('401 Unauthorized API key missing'))).toBe('inputWriting.input.errorCredential');
        expect(classifyInputTranslationErrorKey(new Error('429 Too Many Requests'))).toBe('inputWriting.input.errorRateLimit');
        expect(classifyInputTranslationErrorKey(new Error('Failed to fetch network error'))).toBe('inputWriting.input.errorNetwork');
        expect(classifyInputTranslationErrorKey(new Error('Unknown upstream failure'))).toBe('inputWriting.input.errorGeneric');
        expect(classifyInputTranslationErrorKey(null)).toBe('inputWriting.input.errorGeneric');

        // 空输入展示温和 info 提示且不触发错误抖动
        const emptyHarness = mountHarness({config: {animations: true}});
        const emptyInput = fakeElement('textarea');
        emptyInput.value = '   ';
        emptyHarness.fakeDocument.activeElement = emptyInput;
        await emptyHarness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(emptyHarness.sendMessage).not.toHaveBeenCalled();
        expect(emptyInput.classList.values.has('fluent-input-error')).toBe(false);
        expect(emptyHarness.tooltipRecords.at(-1).ui.mounted.className).toContain('info');
        expect(findTooltipText(emptyHarness.tooltipRecords.at(-1).ui.mounted)).toContain('输入框为空');
        emptyHarness.controller.abort();

        // 原文无需翻译展示温和 info 提示且无红色抖动
        const sameHarness = mountHarness({
            config: {animations: true},
            sendMessage: async () => ({success: true, translatedText: 'Hello'}),
        });
        const sameInput = fakeElement('textarea');
        sameInput.value = 'Hello';
        sameHarness.fakeDocument.activeElement = sameInput;
        await sameHarness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(sameInput.classList.values.has('fluent-input-error')).toBe(false);
        expect(sameHarness.tooltipRecords.at(-1).ui.mounted.className).toContain('info');
        expect(findTooltipText(sameHarness.tooltipRecords.at(-1).ui.mounted)).toContain('无需翻译');
        sameHarness.controller.abort();
    });

    it('富文本双语恢复优先按 prefix/suffix 局部删除保留格式，unsupported 时回退全文恢复，stale 时中止', async () => {
        for (const mode of ['append', 'prepend'] as const) {
            const harness = mountHarness({config: {inputBoxTranslationOutputMode: mode}});
            const rich = fakeElement('div', {contenteditable: 'true'});
            rich.innerText = '原文';
            harness.fakeDocument.activeElement = rich;
            await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));

            // 1) 局部区间移除成功
            editable.replaceEditableText.mockResolvedValueOnce('replaced');
            const restoreBtn = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'restore');
            restoreBtn.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
            await vi.waitFor(() => expect(editable.replaceEditableText).toHaveBeenCalledWith(
                rich,
                '',
                expect.any(Function),
                mode === 'prepend' ? 'prefix' : 'suffix',
                mode === 'prepend' ? '你好\n' : '\n你好',
                expect.any(AbortSignal),
            ));
            harness.controller.abort();
        }

        // 2) 局部区间返回 unsupported 时安全回退到全文恢复
        const fallbackHarness = mountHarness({config: {inputBoxTranslationOutputMode: 'append'}});
        const rich2 = fakeElement('div', {contenteditable: 'true'});
        rich2.innerText = '原文';
        fallbackHarness.fakeDocument.activeElement = rich2;
        await fallbackHarness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        editable.replaceEditableText
            .mockResolvedValueOnce('unsupported')
            .mockResolvedValueOnce('replaced');
        const restoreBtn2 = findTooltipButton(fallbackHarness.tooltipRecords.at(-1).ui.mounted, 'restore');
        restoreBtn2.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await vi.waitFor(() => expect(editable.replaceEditableText).toHaveBeenLastCalledWith(
            rich2,
            '原文',
            expect.any(Function),
            'all',
            '',
            expect.any(AbortSignal),
        ));
        fallbackHarness.controller.abort();

        // 3) 局部区间返回 stale 时直接退出且不回退
        const staleHarness = mountHarness({config: {inputBoxTranslationOutputMode: 'append'}});
        const rich3 = fakeElement('div', {contenteditable: 'true'});
        rich3.innerText = '原文';
        staleHarness.fakeDocument.activeElement = rich3;
        await staleHarness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        editable.replaceEditableText.mockResolvedValueOnce('stale');
        const callsBefore = editable.replaceEditableText.mock.calls.length;
        const restoreBtn3 = findTooltipButton(staleHarness.tooltipRecords.at(-1).ui.mounted, 'restore');
        restoreBtn3.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await vi.waitFor(() => expect(editable.replaceEditableText).toHaveBeenCalledTimes(callsBefore + 1));
        staleHarness.controller.abort();
    });

    it('三连清理在空原文或控件写回失败时中止；双语去重按 (targetLanguage, outputMode) 区分', async () => {
        // 1) 三连移除触发符后原文为空时不写入也不发请求
        const emptyTriple = mountHarness({config: {inputBoxTranslationTrigger: 'triple_equal'}});
        const blankInput = fakeElement('textarea');
        blankInput.value = '   ';
        blankInput.selectionStart = blankInput.selectionEnd = 3;
        emptyTriple.fakeDocument.activeElement = blankInput;
        for (let i = 0; i < 2; i += 1) {
            await emptyTriple.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
            blankInput.value += '=';
            blankInput.selectionStart = blankInput.selectionEnd = blankInput.value.length;
            await emptyTriple.fakeDocument.emit('input', {target: blankInput});
        }
        await emptyTriple.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        expect(emptyTriple.sendMessage).not.toHaveBeenCalled();
        expect(blankInput.value).toBe('   ==');
        emptyTriple.controller.abort();

        // 2) 切换目标语言或输出模式允许对双语结果再次翻译
        const bilingual = mountHarness({config: {inputBoxTranslationOutputMode: 'append', inputBoxTranslationTarget: 'zh'}});
        const ta = fakeElement('textarea');
        ta.value = 'Hello';
        bilingual.fakeDocument.activeElement = ta;
        await bilingual.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(bilingual.sendMessage).toHaveBeenCalledTimes(1);
        bilingual.config.inputBoxTranslationTarget = 'ja';
        await bilingual.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(bilingual.sendMessage).toHaveBeenCalledTimes(2);
        bilingual.controller.abort();
    });

    it('IME 边界修复：在其它输入框开始组字不取消当前请求；快速 IME 连按不重置计数；非模糊键不触发空 code 通配', async () => {
        // 1) 输入框 A 正在翻译时，在输入框 B 开始 compositionstart 不应取消 A
        let release!: (value: unknown) => void;
        const crossIme = mountHarness({sendMessage: () => new Promise(resolve => { release = resolve; })});
        const inputA = fakeElement('textarea');
        inputA.value = 'Draft A';
        const inputB = fakeElement('textarea');
        inputB.value = 'Draft B';
        crossIme.fakeDocument.activeElement = inputA;
        const pending = crossIme.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(crossIme.sendMessage).toHaveBeenCalledOnce());
        await crossIme.fakeDocument.emit('compositionstart', {target: inputB});
        release({success: true, translatedText: '译文A'});
        await pending;
        expect(inputA.value).toBe('译文A');
        crossIme.controller.abort();

        // 2) 快速 IME 三连按：第 2/3 次 keydown 到达时上一次 input 尚未派发但值已写入，先消费再继续计数
        const rapidIme = mountHarness({config: {inputBoxTranslationTrigger: 'triple_equal'}});
        const rapidTa = fakeElement('textarea');
        rapidTa.value = '快速';
        rapidTa.selectionStart = rapidTa.selectionEnd = 2;
        rapidIme.fakeDocument.activeElement = rapidTa;
        // 第 1 键：arm pending，值落地但不触发 input
        await rapidIme.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Equal', keyCode: 229}));
        rapidTa.value += '=';
        rapidTa.selectionStart = rapidTa.selectionEnd = 3;
        // 第 2 键：先消费第 1 键（count=1），再 arm 第 2 键
        await rapidIme.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Equal', keyCode: 229}));
        rapidTa.value += '=';
        rapidTa.selectionStart = rapidTa.selectionEnd = 4;
        // 第 3 键：先消费第 2 键（count=2），再 arm 第 3 键
        await rapidIme.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Equal', keyCode: 229}));
        rapidTa.value += '=';
        rapidTa.selectionStart = rapidTa.selectionEnd = 5;
        await rapidIme.fakeDocument.emit('input', {target: rapidTa});
        expect(rapidIme.sendMessage).toHaveBeenCalledWith(expect.objectContaining({text: '快速'}));
        expect(rapidTa.value).toBe('你好');

        // 第 3 次字符已落地后又紧跟第 4 次 keydown：先消费即触发翻译并直接返回
        rapidTa.value = '连击';
        rapidTa.selectionStart = rapidTa.selectionEnd = 2;
        for (let i = 0; i < 3; i += 1) {
            await rapidIme.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Equal', keyCode: 229}));
            rapidTa.value += '=';
            rapidTa.selectionStart = rapidTa.selectionEnd = rapidTa.value.length;
        }
        await rapidIme.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Equal', keyCode: 229}));
        expect(rapidIme.sendMessage).toHaveBeenCalledWith(expect.objectContaining({text: '连击'}));

        // pendingImeTrigger 在另一个输入框上时重置计数；具体非触发字母即使 keyCode=229 且 code='' 也不触发通配
        const otherTa = fakeElement('textarea');
        otherTa.value = '其他';
        otherTa.selectionStart = otherTa.selectionEnd = 2;
        await rapidIme.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Equal', keyCode: 229}));
        rapidIme.fakeDocument.activeElement = otherTa;
        await rapidIme.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Equal', keyCode: 229}));
        await rapidIme.fakeDocument.emit('keydown', trustedKey({key: 'a', code: '', keyCode: 229}));
        rapidIme.controller.abort();
    });

    it('Escape 在所有提示状态（成功/信息/错误/预览）均可关闭提示，BODY/HTML 焦点走快速通道', async () => {
        const harness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_equal'}});
        const ta = fakeElement('textarea');
        ta.value = 'Hello';
        ta.selectionStart = ta.selectionEnd = 5;
        harness.fakeDocument.activeElement = ta;
        // 先建立一个三连计数，再把焦点移到 BODY/HTML/null 按触发键，验证快速通道会清理序列并直接返回
        await harness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        harness.fakeDocument.activeElement = fakeElement('body');
        await harness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        harness.fakeDocument.activeElement = fakeElement('html');
        await harness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        harness.fakeDocument.activeElement = null;
        await harness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));

        // 切回 ctrl_enter 并触发成功提示，按 Escape 关闭
        harness.config.inputBoxTranslationTrigger = 'ctrl_enter';
        harness.fakeDocument.activeElement = ta;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const esc1 = trustedKey({key: 'Escape'});
        await harness.fakeDocument.emit('keydown', esc1);
        expect(esc1.preventDefault).toHaveBeenCalledOnce();
        expect(harness.tooltipRecords.at(-1).ui.remove).toHaveBeenCalled();

        // 焦点移到 tooltip shadowHost 上按 Escape 同样可关闭
        ta.value = 'Second';
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        harness.fakeDocument.activeElement = harness.tooltipRecords.at(-1).ui.shadowHost;
        const esc2 = trustedKey({key: 'Escape'});
        await harness.fakeDocument.emit('keydown', esc2);
        expect(esc2.preventDefault).toHaveBeenCalledOnce();

        // 焦点移到 BODY 按 Escape 同样可关闭提示
        ta.value = 'Third';
        harness.fakeDocument.activeElement = ta;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        harness.fakeDocument.activeElement = fakeElement('body');
        const esc3 = trustedKey({key: 'Escape'});
        await harness.fakeDocument.emit('keydown', esc3);
        expect(esc3.preventDefault).toHaveBeenCalledOnce();
        harness.controller.abort();
    });

    it('Tooltip 覆盖明暗主题、SVG 图标、一键复制（含剪贴板回退）、大编辑器右上角锚定、滚出视口隐藏、ResizeObserver、悬停/聚焦暂停自动消失与淡出复用', async () => {
        vi.useFakeTimers();
        const records: any[] = [];
        const base = createUiFactory(records);
        const doc: any = new FakeDocument();
        doc.createElementNS = vi.fn((_ns: string, tag: string) => fakeElement(tag));
        doc.execCommand = vi.fn(() => true);
        let resizeCallback: (() => void) | null = null;
        const observe = vi.fn();
        const disconnect = vi.fn();
        const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'));
        const view: any = Object.assign(viewportEventTarget(), {
            innerWidth: 1200,
            innerHeight: 800,
            navigator: {clipboard: {writeText}},
            ResizeObserver: class {
                constructor(cb: () => void) { resizeCallback = cb; }
                observe = observe;
                disconnect = disconnect;
            },
        });
        doc.defaultView = view;

        let activeId = 1;
        const config: InputTranslationContentConfig = {
            on: true,
            theme: 'dark',
            animations: true,
            inputBoxTranslationTrigger: 'ctrl_enter',
            inputBoxTranslationTarget: 'zh',
        };
        const tooltipCtrl = createInputTranslationTooltipController({
            deps: {
                context: {onInvalidated: vi.fn()} as any,
                config,
                isSiteDisabled: () => false,
                readConfigGeneration: () => 0,
                sendMessage: vi.fn(),
                document: doc,
                createUi: base as any,
                logger: {error: vi.fn()},
            },
            later: (cb, delay) => { setTimeout(cb, delay); },
            isEnabled: () => true,
            getActiveRequestId: () => activeId,
            onTooltipDetached: vi.fn(),
        });

        const largeEditor = fakeElement('textarea');
        largeEditor.getBoundingClientRect = vi.fn(() => ({left: 100, top: 200, width: 500, height: 260, bottom: 460}));
        const controller = new AbortController();

        // 0) 未挂载时 getHost() 安全返回 null，不空指针崩溃
        expect(tooltipCtrl.getHost()).toBeNull();

        // 1) 大编辑器右上角锚定 + dark 主题 + SVG 图标（success/info/error）+ ResizeObserver
        const mounted: any = await tooltipCtrl.show(largeEditor, 'inputWriting.input.tooltipTranslated', 'success', 1, controller.signal);
        expect(tooltipCtrl.getHost()).toBe(records[0].ui.shadowHost);
        expect(mounted.getAttribute('data-theme')).toBe('dark');
        expect(doc.createElementNS).toHaveBeenCalled();
        expect(observe).toHaveBeenCalledWith(largeEditor);
        expect(mounted.style.top).toBe('144px');
        resizeCallback!();

        // 滚动且视口尺寸未变化时，不重复写入 maxWidth/maxHeight/paddingBlock 避免强制重排
        const styleWrites: string[] = [];
        const origMaxWidth = mounted.style.maxWidth;
        Object.defineProperty(mounted.style, 'maxWidth', {
            configurable: true,
            get: () => origMaxWidth,
            set: (val: string) => { styleWrites.push(val); },
        });
        view.emit('scroll');
        expect(styleWrites).toEqual([]);
        delete mounted.style.maxWidth;
        mounted.style.maxWidth = origMaxWidth;

        // 大编辑器紧贴顶部时落在编辑区内上方（rectTop + 8）；切换为非交互 info 态时重置 pointerInside/focusInside
        mounted.listeners.get('mouseenter')[0]({});
        mounted.listeners.get('focusin')[0]({});
        largeEditor.getBoundingClientRect = vi.fn(() => ({left: 100, top: 2, width: 500, height: 260, bottom: 262}));
        config.theme = 'light';
        await tooltipCtrl.show(largeEditor, 'inputWriting.input.tooltipNoChange', 'info', 1, controller.signal);
        expect(mounted.getAttribute('data-theme')).toBe('light');
        expect(mounted.style.top).toBe('12px');
        // 之前悬停/聚焦状态已重置，自动消失不会被锁死
        tooltipCtrl.dismissLater(1, 300);
        await vi.advanceTimersByTimeAsync(100);
        expect(tooltipCtrl.isVisible()).toBe(true);

        // 目标完全滚出视口时自动隐藏（visibility: hidden）
        largeEditor.getBoundingClientRect = vi.fn(() => ({left: 100, top: -300, width: 500, height: 200, bottom: -100}));
        view.emit('scroll');
        expect(mounted.style.visibility).toBe('hidden');

        // 2) 切换到另一个元素并渲染降级预览 + 一键复制（Clipboard API 成功 / 降级 execCommand 成功 / 降级失败）
        const otherEditor = fakeElement('textarea');
        otherEditor.getBoundingClientRect = vi.fn(() => ({left: 20, top: 100, width: 200, height: 40, bottom: 140}));
        await tooltipCtrl.show(otherEditor, 'inputWriting.input.tooltipPreviewTitle', 'error', 1, controller.signal, undefined, '复制测试译文');
        expect(records).toHaveLength(1); // 单 ShadowRoot 复用！
        const copyBtn = findTooltipButton(mounted, 'copy');
        const mousedownEvt = {preventDefault: vi.fn()};
        copyBtn.listeners.get('mousedown')[0](mousedownEvt);
        expect(mousedownEvt.preventDefault).toHaveBeenCalledOnce();
        // 非可信点击忽略
        copyBtn.listeners.get('click')[0]({isTrusted: false, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        expect(writeText).not.toHaveBeenCalled();
        // 可信点击走 Clipboard API 成功
        copyBtn.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await vi.waitFor(() => expect(copyBtn.textContent).toBe('已复制译文'));
        // Clipboard API 拒绝时回退 execCommand('copy')
        copyBtn.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await vi.waitFor(() => expect(doc.execCommand).toHaveBeenCalledWith('copy'));
        expect(copyBtn.textContent).toBe('已复制译文');
        // Clipboard API 不可用且 execCommand 抛错时展示失败提示
        view.navigator = {};
        doc.execCommand = vi.fn(() => { throw new Error('copy denied'); });
        copyBtn.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await vi.waitFor(() => expect(copyBtn.textContent).toBe('复制失败，请手动复制'));

        // 3) 悬停与聚焦暂停自动消失，离开后恢复并最终淡出销毁
        tooltipCtrl.dismissLater(1, 2000);
        mounted.listeners.get('mouseenter')[0]({});
        await vi.advanceTimersByTimeAsync(5000);
        expect(tooltipCtrl.isVisible()).toBe(true);
        mounted.listeners.get('focusin')[0]({});
        mounted.listeners.get('mouseleave')[0]({});
        await vi.advanceTimersByTimeAsync(5000);
        expect(tooltipCtrl.isVisible()).toBe(true);
        mounted.listeners.get('focusout')[0]({});
        // 请求代次变化时不再触发旧自动消失
        activeId = 2;
        mounted.listeners.get('focusout')[0]({});
        activeId = 1;
        tooltipCtrl.dismissLater(1, 500);
        await vi.advanceTimersByTimeAsync(500);
        expect(mounted.classList.values.has('hide')).toBe(true);
        await vi.advanceTimersByTimeAsync(250);
        expect(records[0].ui.remove).toHaveBeenCalledOnce();
        expect(disconnect).toHaveBeenCalled();

        // 4) 刚创建即在 10ms 动画前淡出时，later 回调不再重新添加 show；卸载后再收到迟到 ResizeObserver 回调安全忽略
        await tooltipCtrl.show(otherEditor, 'inputWriting.input.tooltipTranslated', 'success', 1, controller.signal);
        tooltipCtrl.remove(1);
        resizeCallback!();
        await vi.advanceTimersByTimeAsync(15);
        expect(records[1].ui.mounted.classList.values.has('show')).toBe(false);
        tooltipCtrl.clearFading();
        expect(records[1].ui.remove).toHaveBeenCalledOnce();
    });

    it('支持 <body contenteditable="true">、iframe designMode、三连双语去重、非触发键零 getComputedStyle 与同步 preventDefault', async () => {
        // 1) <body contenteditable="true"> 不被 BODY 快速通道跳过
        const bodyHarness = mountHarness();
        const editableBody = fakeElement('body', {contenteditable: 'true'});
        editableBody.isContentEditable = true;
        editableBody.innerText = 'Editable body';
        bodyHarness.fakeDocument.activeElement = editableBody;
        await bodyHarness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(bodyHarness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({text: 'Editable body'}));
        bodyHarness.controller.abort();

        // 2) 同源 iframe 内 designMode === 'on' 的 body 不被快速通道跳过
        const dmHarness = mountHarness();
        const dmDoc: any = {designMode: 'on'};
        const dmBody = fakeElement('body');
        dmBody.ownerDocument = dmDoc;
        dmBody.innerText = 'Iframe draft';
        dmDoc.body = dmBody;
        dmDoc.activeElement = dmBody;
        const iframeEl = fakeElement('iframe');
        iframeEl.contentDocument = dmDoc;
        dmHarness.fakeDocument.activeElement = iframeEl;
        await dmHarness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(dmHarness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({text: 'Iframe draft'}));
        dmHarness.controller.abort();

        // 3) 非触发键在 resolveInputTarget 之前预过滤，普通打字不触发 getComputedStyle
        const perfHarness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_space'}});
        const getComputedStyleSpy = vi.fn(() => ({getPropertyValue: () => 'none'}));
        const textInput = fakeElement('input');
        textInput.ownerDocument = {defaultView: {getComputedStyle: getComputedStyleSpy}};
        perfHarness.fakeDocument.activeElement = textInput;
        await perfHarness.fakeDocument.emit('keydown', trustedKey({key: 'a', code: 'KeyA'}));
        expect(getComputedStyleSpy).not.toHaveBeenCalled();
        perfHarness.controller.abort();

        // 4) 三连双语去重：首次双语翻译后再次三连触发仅清理触发符，不重复发请求
        const dedupHarness = mountHarness({
            config: {inputBoxTranslationTrigger: 'triple_equal', inputBoxTranslationOutputMode: 'append'},
        });
        const ta = fakeElement('textarea');
        ta.value = '原文';
        ta.selectionStart = ta.selectionEnd = 2;
        dedupHarness.fakeDocument.activeElement = ta;
        const tripleEqual = async () => {
            for (let i = 0; i < 2; i += 1) {
                await dedupHarness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
                ta.value += '=';
                ta.selectionStart = ta.selectionEnd = ta.value.length;
                await dedupHarness.fakeDocument.emit('input', {target: ta});
            }
            const third = trustedKey({key: '=', code: 'Equal'});
            await dedupHarness.fakeDocument.emit('keydown', third);
            return third;
        };
        await tripleEqual();
        expect(dedupHarness.sendMessage).toHaveBeenCalledTimes(1);
        expect(ta.value).toBe('原文\n你好');
        ta.selectionStart = ta.selectionEnd = ta.value.length;
        await tripleEqual();
        expect(dedupHarness.sendMessage).toHaveBeenCalledTimes(1);
        expect(ta.value).toBe('原文\n你好');
        dedupHarness.controller.abort();

        // 5) 两次 IME 后第三次直接按键时 preventDefault 必须在同步帧立即执行（早于任何 await）
        const syncHarness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_equal'}});
        const syncTa = fakeElement('textarea');
        syncTa.value = '同步';
        syncTa.selectionStart = syncTa.selectionEnd = 2;
        syncHarness.fakeDocument.activeElement = syncTa;
        // 第 1 次 IME + 第 2 次 IME（值落地未发 input）
        await syncHarness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Equal', keyCode: 229}));
        syncTa.value += '=';
        syncTa.selectionStart = syncTa.selectionEnd = 3;
        await syncHarness.fakeDocument.emit('keydown', trustedKey({key: 'Process', code: 'Equal', keyCode: 229}));
        syncTa.value += '=';
        syncTa.selectionStart = syncTa.selectionEnd = 4;
        // 第 3 次同步按键：在 emit 返回的 Promise 尚未 await 前就必须同步调用 preventDefault！
        const thirdKey = trustedKey({key: '=', code: 'Equal'});
        const pendingThird = syncHarness.fakeDocument.emit('keydown', thirdKey);
        expect(thirdKey.preventDefault).toHaveBeenCalledOnce();
        expect(thirdKey.stopPropagation).toHaveBeenCalledOnce();
        await pendingThird;
        expect(syncHarness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({text: '同步'}));
        syncHarness.controller.abort();

        // 6) 扩展写回期间引发的宿主 input 事件不递增 editGeneration，保证后续恢复原文仍有效
        editable.replaceEditableText.mockClear();
        const editGenHarness = mountHarness();
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = 'Hello';
        editGenHarness.fakeDocument.activeElement = rich;
        editable.replaceEditableText.mockImplementationOnce(async () => {
            rich.innerText = '';
            await editGenHarness.fakeDocument.emit('input', {target: rich});
            rich.innerText = '你好';
            await editGenHarness.fakeDocument.emit('input', {target: rich});
            return 'replaced';
        });
        await editGenHarness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const restoreBtn = findTooltipButton(editGenHarness.tooltipRecords.at(-1).ui.mounted, 'restore');
        restoreBtn.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await vi.waitFor(() => expect(editable.replaceEditableText).toHaveBeenCalledTimes(2));
        editGenHarness.controller.abort();

        // 7) 已处于干净状态时重复 invalidate() 为幂等无操作
        const idempotentHarness = mountHarness();
        idempotentHarness.feature.invalidate();
        idempotentHarness.controller.abort();
    });

    it('覆盖翻译中动画取消、已断开节点提前退出与含非元素节点的 composedPath 路径', async () => {
        // 1) animations: true 在翻译中直接 invalidate 清理 null timer 的 translating 记录
        const animating = mountHarness({
            config: {animations: true},
            sendMessage: () => new Promise(() => {}),
        });
        const animTa = fakeElement('textarea');
        animTa.value = 'Hello';
        animating.fakeDocument.activeElement = animTa;
        const inFlight = animating.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(animating.sendMessage).toHaveBeenCalledOnce());
        expect(animTa.classList.values.has('fluent-input-translating')).toBe(true);
        animating.feature.invalidate();
        await inFlight;
        expect(animTa.classList.values.size).toBe(0);

        // 2) composedPath 包含无 tagName 的 Document/Window 节点时安全跳过
        const nonElemHarness = mountHarness({sendMessage: () => new Promise(() => {})});
        const ta2 = fakeElement('textarea');
        ta2.value = 'Draft';
        nonElemHarness.fakeDocument.activeElement = ta2;
        const run2 = nonElemHarness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        await vi.waitFor(() => expect(nonElemHarness.sendMessage).toHaveBeenCalledOnce());
        await nonElemHarness.fakeDocument.emit('input', {
            target: nonElemHarness.fakeDocument,
            composedPath: () => [nonElemHarness.fakeDocument, ta2],
        });
        nonElemHarness.controller.abort();
        await run2;

        // 3) 已断开连接的输入框在 handleInputBoxTranslation 入口即被拦截
        const disconnected = mountHarness();
        const detachedTa = fakeElement('textarea');
        detachedTa.value = 'Detached';
        detachedTa.isConnected = false;
        disconnected.fakeDocument.activeElement = detachedTa;
        await disconnected.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(disconnected.sendMessage).not.toHaveBeenCalled();
        disconnected.controller.abort();
        animating.controller.abort();
    });

    it('optionalFeatures 统一要求 on === true，且 sync 卸载后 dispose 不重复调用 invalidate', () => {
        const activation = new AbortController();
        const inputMount = vi.fn();
        const inputInvalidate = vi.fn();
        const config: {on?: boolean; inputBoxTranslationTrigger?: string} = {
            on: undefined,
            inputBoxTranslationTrigger: 'ctrl_enter',
        };
        const runtime = createOptionalContentFeatureRuntime({
            activationSignal: activation.signal,
            config,
            isSiteDisabled: () => false,
            inputTranslationFeature: {mount: inputMount, invalidate: inputInvalidate},
            mountParagraphCopyContentFeature: vi.fn(),
            mountSectionTranslationContentFeature: vi.fn(),
        });
        runtime.sync();
        expect(inputMount).not.toHaveBeenCalled();

        config.on = true;
        runtime.sync();
        expect(inputMount).toHaveBeenCalledOnce();

        config.inputBoxTranslationTrigger = 'disabled';
        runtime.sync();
        expect(inputInvalidate).toHaveBeenCalledOnce();

        runtime.dispose();
        expect(inputInvalidate).toHaveBeenCalledOnce();
    });

    it('三连触发跳过空行缩进、行首分隔符、未闭合代码块与空输入（直按与 IME 均不吞键），并展示本地化目标语言详情', async () => {
        // 1) 空行缩进 3 个空格：不触发翻译且第 3 个空格不 preventDefault
        const indentHarness = mountHarness({config: {inputBoxTranslationTrigger: 'triple_space'}});
        const ta = fakeElement('textarea');
        ta.value = 'First line\n';
        ta.selectionStart = ta.selectionEnd = ta.value.length;
        indentHarness.fakeDocument.activeElement = ta;
        for (let i = 0; i < 2; i += 1) {
            await indentHarness.fakeDocument.emit('keydown', trustedKey({key: ' ', code: 'Space'}));
            ta.value += ' ';
            ta.selectionStart = ta.selectionEnd = ta.value.length;
            await indentHarness.fakeDocument.emit('input', {target: ta});
        }
        const thirdSpace = trustedKey({key: ' ', code: 'Space'});
        await indentHarness.fakeDocument.emit('keydown', thirdSpace);
        expect(thirdSpace.preventDefault).not.toHaveBeenCalled();
        expect(indentHarness.sendMessage).not.toHaveBeenCalled();

        // 2) 未闭合 Markdown fenced code block 内按三连空格不触发也不吞键
        ta.value = '```ts\nconst x = 1';
        ta.selectionStart = ta.selectionEnd = ta.value.length;
        for (let i = 0; i < 2; i += 1) {
            await indentHarness.fakeDocument.emit('keydown', trustedKey({key: ' ', code: 'Space'}));
            ta.value += ' ';
            ta.selectionStart = ta.selectionEnd = ta.value.length;
            await indentHarness.fakeDocument.emit('input', {target: ta});
        }
        const fenceThird = trustedKey({key: ' ', code: 'Space'});
        await indentHarness.fakeDocument.emit('keydown', fenceThird);
        expect(fenceThird.preventDefault).not.toHaveBeenCalled();
        expect(indentHarness.sendMessage).not.toHaveBeenCalled();

        // 已断开 DOM 的输入控件在第 3 键时安全中止三连触发
        ta.value = 'Hello';
        ta.selectionStart = ta.selectionEnd = ta.value.length;
        for (let i = 0; i < 2; i += 1) {
            await indentHarness.fakeDocument.emit('keydown', trustedKey({key: ' ', code: 'Space'}));
            ta.value += ' ';
            ta.selectionStart = ta.selectionEnd = ta.value.length;
            await indentHarness.fakeDocument.emit('input', {target: ta});
        }
        ta.isConnected = false;
        await indentHarness.fakeDocument.emit('keydown', trustedKey({key: ' ', code: 'Space'}));
        expect(indentHarness.sendMessage).not.toHaveBeenCalled();
        indentHarness.controller.abort();

        // 3) 行首输入 ---（IME 路径）：不触发翻译且不调用 preventDefault
        const dashIme = mountHarness({config: {inputBoxTranslationTrigger: 'triple_dash'}});
        const md = fakeElement('textarea');
        md.value = 'Title\n';
        md.selectionStart = md.selectionEnd = md.value.length;
        dashIme.fakeDocument.activeElement = md;
        for (let i = 0; i < 3; i += 1) {
            const imeEvt = trustedKey({key: 'Process', code: 'Minus', keyCode: 229});
            await dashIme.fakeDocument.emit('keydown', imeEvt);
            md.value += '-';
            md.selectionStart = md.selectionEnd = md.value.length;
            await dashIme.fakeDocument.emit('input', {target: md});
            expect(imeEvt.preventDefault).not.toHaveBeenCalled();
        }
        expect(dashIme.sendMessage).not.toHaveBeenCalled();
        dashIme.controller.abort();

        // 4) contenteditable 空段落（\n\n）与句首光标均被跳过，句中光标与正常句尾放行并展示目标语言详情（· English）
        const ceHarness = mountHarness({
            config: {inputBoxTranslationTrigger: 'triple_equal', inputBoxTranslationTarget: 'en', uiLanguage: 'zh-CN'},
        });
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = 'Hello\n\n';
        ceHarness.fakeDocument.activeElement = rich;
        editable.readEditableCaretState
            .mockReturnValueOnce({text: 'Hello', caret: 5})
            .mockReturnValueOnce({text: 'Hello=', caret: 6})
            .mockReturnValueOnce({text: 'Hello==', caret: 7});
        await ceHarness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        await ceHarness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        const thirdEmptyBlock = trustedKey({key: '=', code: 'Equal'});
        await ceHarness.fakeDocument.emit('keydown', thirdEmptyBlock);
        expect(thirdEmptyBlock.preventDefault).not.toHaveBeenCalled();
        expect(ceHarness.sendMessage).not.toHaveBeenCalled();

        // 光标后存在签名或后续段落时，通过 readEditablePrefixBeforeCaret 保留块级换行并阻止空行三连误触发
        const lineNode = {nodeType: 1, tagName: 'P', getAttribute: () => null, childNodes: []};
        const firstLine = {
            nodeType: 1,
            tagName: 'P',
            getAttribute: () => null,
            childNodes: [{nodeType: 3, textContent: 'Hello'}],
        };
        const gmailRich = fakeElement('div', {contenteditable: 'true'});
        gmailRich.innerText = 'Hello\n\n-- Bob';
        gmailRich.contains = (node: unknown) => node === lineNode;
        gmailRich.ownerDocument = {
            getSelection: () => ({isCollapsed: true, focusNode: lineNode, focusOffset: 0}),
            createRange: () => ({
                setStart: vi.fn(),
                setEnd: vi.fn(),
                cloneContents: () => ({nodeType: 11, childNodes: [firstLine, lineNode]}),
            }),
        };
        ceHarness.fakeDocument.activeElement = gmailRich;
        editable.readEditableCaretState
            .mockReturnValueOnce({text: 'Hello-- Bob', caret: 5})
            .mockReturnValueOnce({text: 'Hello=-- Bob', caret: 6})
            .mockReturnValueOnce({text: 'Hello==-- Bob', caret: 7});
        await ceHarness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        await ceHarness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        const gmailThird = trustedKey({key: '=', code: 'Equal'});
        await ceHarness.fakeDocument.emit('keydown', gmailThird);
        expect(gmailThird.preventDefault).not.toHaveBeenCalled();
        expect(ceHarness.sendMessage).not.toHaveBeenCalled();
        ceHarness.fakeDocument.activeElement = rich;

        // 光标位于正文中间（caret < text.length）放行并携带目标语言详情
        rich.innerText = 'Hello world';
        editable.readEditableCaretState
            .mockReturnValueOnce({text: 'Hello world', caret: 5})
            .mockReturnValueOnce({text: 'Hello= world', caret: 6})
            .mockReturnValueOnce({text: 'Hello== world', caret: 7});
        await ceHarness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        await ceHarness.fakeDocument.emit('keydown', trustedKey({key: '=', code: 'Equal'}));
        const midThird = trustedKey({key: '=', code: 'Equal'});
        await ceHarness.fakeDocument.emit('keydown', midThird);
        expect(midThird.preventDefault).toHaveBeenCalledOnce();
        expect(ceHarness.sendMessage).toHaveBeenCalledOnce();
        const successTooltip = ceHarness.tooltipRecords.at(-1).ui.mounted;
        expect(findTooltipText(successTooltip)).toContain('已翻译');
        expect(findTooltipText(successTooltip)).toContain('· English');
        ceHarness.controller.abort();
    });

    it('Tooltip 支持同源 iframe 偏移、富文本光标锚定、长文本域可见区锚定、横向离屏隐藏与 auto 宿主亮度采样', async () => {
        const records: any[] = [];
        const base = createUiFactory(records);
        const doc = new FakeDocument() as any;
        const view = Object.assign(viewportEventTarget(), {
            innerWidth: 1024,
            innerHeight: 768,
        });
        doc.defaultView = view;
        const config: InputTranslationContentConfig = {
            on: true,
            uiLanguage: 'zh-CN',
            theme: 'auto',
            animations: false,
            inputBoxTranslationTrigger: 'ctrl_enter',
            inputBoxTranslationTarget: 'en',
        };
        const tooltipCtrl = createInputTranslationTooltipController({
            deps: {
                context: {onInvalidated: vi.fn()} as any,
                config,
                isSiteDisabled: () => false,
                readConfigGeneration: () => 0,
                sendMessage: vi.fn(),
                document: doc,
                createUi: base as any,
                logger: {error: vi.fn()},
            },
            later: (cb) => cb(),
            isEnabled: () => true,
            getActiveRequestId: () => 1,
            onTooltipDetached: vi.fn(),
        });
        const signal = new AbortController().signal;

        // 1) 同源 iframe 偏移叠加、无 frameElement 停止、跨域抛错保护，以及同源 iframe 内滚动跟随与卸载清理
        const iframeView = Object.assign(viewportEventTarget(), {
            frameElement: null as any,
        });
        const iframeEl = {
            ownerDocument: doc,
            getBoundingClientRect: () => ({left: 100, top: 50, right: 600, bottom: 450, width: 500, height: 400}),
        };
        iframeView.frameElement = iframeEl;
        const iframeDoc = {defaultView: iframeView} as unknown as Document;
        let innerRect = {left: 20, top: 30, right: 120, bottom: 60, width: 100, height: 30};
        const innerTarget = {
            ...fakeElement('input'),
            ownerDocument: iframeDoc,
            getBoundingClientRect: () => innerRect,
        } as unknown as HTMLElement;
        expect(getViewportElementRect(innerTarget, doc)).toEqual({
            left: 120, top: 80, right: 220, bottom: 110, width: 100, height: 30,
        });

        const iframeMounted: any = await tooltipCtrl.show(
            innerTarget, 'inputWriting.input.tooltipTranslated', 'success', 1, signal,
        );
        expect(iframeMounted.style.top).toBe('122px');
        // iframe 内部滚动触发重定位
        innerRect = {left: 20, top: 90, right: 120, bottom: 120, width: 100, height: 30};
        iframeView.emit('scroll');
        expect(iframeMounted.style.top).toBe('182px');
        // 卸载后彻底移除 iframe 滚动监听
        tooltipCtrl.remove(undefined, true);
        innerRect = {left: 20, top: 200, right: 120, bottom: 230, width: 100, height: 30};
        iframeView.emit('scroll');
        expect(iframeMounted.style.top).toBe('182px');

        const detachedFrameDoc = {defaultView: {frameElement: null}} as unknown as Document;
        const detachedTarget = {
            ...fakeElement('input'),
            ownerDocument: detachedFrameDoc,
            getBoundingClientRect: () => ({left: 10, top: 20, width: 50, bottom: 40}),
        } as unknown as HTMLElement;
        expect(getViewportElementRect(detachedTarget, doc)).toEqual({
            left: 10, top: 20, right: 60, bottom: 40, width: 50, height: 20,
        });

        const throwingFrameDoc = {
            defaultView: {get frameElement() { throw new Error('SecurityError'); }},
        } as unknown as Document;
        const throwingTarget = {
            ...fakeElement('input'),
            ownerDocument: throwingFrameDoc,
            getBoundingClientRect: () => ({left: 15, top: 25, right: 65, bottom: 45, width: 50, height: 20}),
        } as unknown as HTMLElement;
        expect(getViewportElementRect(throwingTarget, doc)).toEqual({
            left: 15, top: 25, right: 65, bottom: 45, width: 50, height: 20,
        });

        // 2) auto 主题按宿主背景亮度采样：深色 -> dark，浅色 -> light，透明链/异常 -> auto
        const styles = new Map<unknown, {backgroundColor?: string}>();
        const darkParent = {parentElement: null};
        const transparentChild = {
            ...fakeElement('textarea'),
            ownerDocument: {defaultView: {getComputedStyle: (el: unknown) => styles.get(el) ?? {backgroundColor: ''}}},
            parentElement: darkParent,
            getBoundingClientRect: () => ({left: 100, top: -400, right: 600, bottom: 500, width: 500, height: 900}),
        } as unknown as HTMLElement;
        styles.set(transparentChild, {backgroundColor: 'rgba(0, 0, 0, 0)'});
        styles.set(darkParent, {backgroundColor: 'rgb(24, 24, 27)'});
        const mounted: any = await tooltipCtrl.show(
            transparentChild, 'inputWriting.input.tooltipTranslated', 'success', 1, signal, undefined, undefined, 'English',
        );
        expect(mounted.getAttribute('data-theme')).toBe('dark');
        // 顶部滚出视口的长 textarea 锚定在视口可见区域内，不出现负坐标偏移
        expect(Number.parseFloat(mounted.style.top)).toBeGreaterThanOrEqual(8);
        expect(mounted.style.visibility).toBe('');
        expect(findTooltipText(mounted)).toContain('· English');

        // 浅色背景采样 -> light
        styles.set(darkParent, {backgroundColor: 'rgba(255, 255, 255, 0.92)'});
        await tooltipCtrl.show(transparentChild, 'inputWriting.input.tooltipNoChange', 'info', 1, signal);
        expect(mounted.getAttribute('data-theme')).toBe('light');

        // 全部透明或空背景 -> 回退 auto；getComputedStyle 抛错 -> 回退 auto
        styles.set(darkParent, {});
        await tooltipCtrl.show(transparentChild, 'inputWriting.input.tooltipNoChange', 'info', 1, signal);
        expect(mounted.getAttribute('data-theme')).toBe('auto');

        const throwingStyleEl = {
            ...fakeElement('input'),
            ownerDocument: {defaultView: {getComputedStyle: () => { throw new Error('blocked'); }}},
            getBoundingClientRect: () => ({left: 1200, top: 100, right: 1300, bottom: 130, width: 100, height: 30}),
        } as unknown as HTMLElement;
        await tooltipCtrl.show(throwingStyleEl, 'inputWriting.input.tooltipNoChange', 'info', 1, signal);
        expect(mounted.getAttribute('data-theme')).toBe('auto');
        // 横向完全超出视口右侧时隐藏提示
        expect(mounted.style.visibility).toBe('hidden');

        // 3) contenteditable 活动光标锚定（常规上方/下方、ShadowRoot 选区、全零矩形与离屏光标回退）
        const caretNode = {};
        let caretRangeRect = {left: 220, top: 300, right: 222, bottom: 320, width: 2, height: 20};
        let shadowSelection: unknown = {
            rangeCount: 1,
            getRangeAt: () => ({
                endContainer: caretNode,
                getBoundingClientRect: () => caretRangeRect,
            }),
        };
        const richCaret = {
            ...fakeElement('div', {contenteditable: 'true'}),
            ownerDocument: doc,
            contains: (node: unknown) => node === caretNode,
            getRootNode: () => ({getSelection: () => shadowSelection}),
            getBoundingClientRect: () => ({left: 50, top: 50, right: 750, bottom: 700, width: 700, height: 650}),
        } as unknown as HTMLElement;
        await tooltipCtrl.show(richCaret, 'inputWriting.input.tooltipTranslated', 'success', 1, signal);
        expect(mounted.style.left).toBe('220px');
        expect(mounted.style.top).toBe('332px');

        // 光标贴近底部时翻到光标上方
        caretRangeRect = {left: 220, top: 730, right: 222, bottom: 750, width: 2, height: 20};
        await tooltipCtrl.show(richCaret, 'inputWriting.input.tooltipTranslated', 'success', 1, signal);
        expect(mounted.style.top).toBe('674px');

        // 光标矩形全零时回退到大编辑器锚定
        caretRangeRect = {left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0};
        await tooltipCtrl.show(richCaret, 'inputWriting.input.tooltipTranslated', 'success', 1, signal);
        expect(mounted.style.left).toBe('662px');

        // 光标在视口外或不在宿主内时同样回退；shadowRoot 无选区时回退到 ownerDocument.getSelection
        shadowSelection = null;
        doc.getSelection = () => ({
            rangeCount: 1,
            getRangeAt: () => ({
                endContainer: {},
                getBoundingClientRect: () => ({left: 220, top: 300, right: 222, bottom: 320, width: 2, height: 20}),
            }),
        });
        await tooltipCtrl.show(richCaret, 'inputWriting.input.tooltipTranslated', 'success', 1, signal);
        expect(mounted.style.left).toBe('662px');

        doc.getSelection = () => ({
            rangeCount: 1,
            getRangeAt: () => ({
                endContainer: caretNode,
                getBoundingClientRect: () => ({left: 220, top: -80, right: 222, bottom: -60, width: 2, height: 20}),
            }),
        });
        await tooltipCtrl.show(richCaret, 'inputWriting.input.tooltipTranslated', 'success', 1, signal);
        expect(mounted.style.left).toBe('662px');

        tooltipCtrl.remove(undefined, true);
    });

    it('Issue #1430：原生控件支持 // 部分翻译、/ja 目标语言覆盖、双语模式、选区优先与完整恢复原文', async () => {
        const harness = mountHarness({
            config: {
                inputBoxTranslationTrigger: 'ctrl_enter',
                inputBoxTranslationTarget: 'en',
                inputBoxTranslationDelimiterEnabled: true,
                inputBoxTranslationDelimiter: '//',
                uiLanguage: 'zh-CN',
            },
            sendMessage: vi.fn(async (msg: any) => {
                if (msg.type === 'inputBoxTranslation') {
                    if (msg.targetLang === 'ja') return {success: true, translatedText: '明日また確認します'};
                    return {success: true, translatedText: `EN:${msg.text}`};
                }
                return {success: true};
            }),
        });

        // 1) textarea 含 URL 与末尾 //：跳过 URL，仅替换 // 之后，并可一键无损恢复（含原分隔符）
        const area = fakeElement('textarea');
        area.value = 'Check https://a.com/ja , // 顺便问一下';
        area.selectionStart = area.selectionEnd = area.value.length;
        harness.fakeDocument.activeElement = area;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(harness.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'inputBoxTranslation',
            text: '顺便问一下',
            targetLang: 'en',
        }));
        expect(area.value).toBe('Check https://a.com/ja , EN:顺便问一下');
        const restoreBtn = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'restore');
        await restoreBtn.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        expect(area.value).toBe('Check https://a.com/ja , // 顺便问一下');

        // 2) /ja 语言指令覆盖目标语言并在提示条中展示目标语言，双语 append 模式去除分隔符
        harness.config.inputBoxTranslationOutputMode = 'append';
        area.value = 'Thanks! /ja 明天再确认一下';
        area.selectionStart = area.selectionEnd = area.value.length;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(harness.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
            type: 'inputBoxTranslation',
            text: '明天再确认一下',
            targetLang: 'ja',
        }));
        expect(area.value).toBe('Thanks! 明天再确认一下\n明日また確認します');
        expect(findTooltipText(harness.tooltipRecords.at(-1).ui.mounted)).toContain('日本語');
        const restoreJa = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'restore');
        await restoreJa.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        expect(area.value).toBe('Thanks! /ja 明天再确认一下');

        // 3) 显式选区优先于分隔符
        harness.config.inputBoxTranslationOutputMode = 'replace';
        area.value = 'Hello // 世界';
        area.selectionStart = 0;
        area.selectionEnd = 5;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(harness.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
            text: 'Hello',
            targetLang: 'en',
        }));
        expect(area.value).toBe('EN:Hello // 世界');

        // 4) 分隔符后仅空白时提示空内容，不翻译前缀
        const callsBeforeEmpty = harness.sendMessage.mock.calls.length;
        area.value = 'Keep prefix //   ';
        area.selectionStart = area.selectionEnd = area.value.length;
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(harness.sendMessage.mock.calls.length).toBe(callsBeforeEmpty);
        expect(area.value).toBe('Keep prefix //   ');
        expect(findTooltipText(harness.tooltipRecords.at(-1).ui.mounted)).toContain('输入框为空');

        // 5) triple_space 触发会先清除末尾连续触发空格，再准确解析 // 部分翻译
        harness.config.inputBoxTranslationTrigger = 'triple_space';
        area.value = 'Keep prefix // 三连空格测试';
        area.selectionStart = area.selectionEnd = area.value.length;
        for (let i = 0; i < 2; i += 1) {
            await harness.fakeDocument.emit('keydown', trustedKey({key: ' ', code: 'Space'}));
            area.value += ' ';
            area.selectionStart = area.selectionEnd = area.value.length;
            await harness.fakeDocument.emit('input', {target: area});
        }
        await harness.fakeDocument.emit('keydown', trustedKey({key: ' ', code: 'Space'}));
        expect(harness.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
            text: '三连空格测试',
            targetLang: 'en',
        }));
        expect(area.value).toBe('Keep prefix EN:三连空格测试');

        // 6) inputBoxTranslationConfigKey 反映分隔符开关与字符变化
        expect(inputBoxTranslationConfigKey({...harness.config, inputBoxTranslationDelimiterEnabled: true, inputBoxTranslationDelimiter: '@@'}))
            .not.toBe(inputBoxTranslationConfigKey({...harness.config, inputBoxTranslationDelimiterEnabled: false}));
    });

    it('Issue #1430：contenteditable 通过尾部 suffix Range 局部替换与恢复，失败时自动降级预览卡', async () => {
        const harness = mountHarness({
            config: {
                inputBoxTranslationTrigger: 'ctrl_enter',
                inputBoxTranslationTarget: 'en',
                inputBoxTranslationOutputMode: 'prepend',
                inputBoxTranslationDelimiterEnabled: true,
                inputBoxTranslationDelimiter: '//',
                uiLanguage: 'zh-CN',
            },
            sendMessage: vi.fn(async () => ({success: true, translatedText: 'Translated tail'})),
        });
        const rich = fakeElement('div', {contenteditable: 'true'});
        rich.innerText = 'Intro // 原文尾部';
        harness.fakeDocument.activeElement = rich;

        // 尾部局部替换 + 局部恢复（prepend 模式）
        editable.replaceEditableText.mockImplementationOnce(async (el: any, value: string, _isCurrent: any, mode: string, tail: string) => {
            expect(mode).toBe('suffix');
            expect(tail).toBe('// 原文尾部');
            expect(value).toBe('Translated tail\n原文尾部');
            el.innerText = 'Intro Translated tail\n原文尾部';
            return 'replaced';
        });
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(rich.innerText).toBe('Intro Translated tail\n原文尾部');

        // 局部恢复返回 replaced
        const restore1 = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'restore');
        editable.replaceEditableText.mockImplementationOnce(async (el: any, value: string, _isCurrent: any, mode: string, tail: string) => {
            expect(mode).toBe('suffix');
            expect(value).toBe('// 原文尾部');
            expect(tail).toBe('Translated tail\n原文尾部');
            el.innerText = 'Intro // 原文尾部';
            return 'replaced';
        });
        await restore1.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        expect(rich.innerText).toBe('Intro // 原文尾部');

        // 局部恢复返回 unsupported 时回退全文恢复（append 模式）
        harness.config.inputBoxTranslationOutputMode = 'append';
        editable.replaceEditableText.mockImplementationOnce(async (el: any, value: string) => {
            expect(value).toBe('原文尾部\nTranslated tail');
            el.innerText = 'Intro 原文尾部\nTranslated tail';
            return 'replaced';
        });
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const restore2 = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'restore');
        editable.replaceEditableText
            .mockResolvedValueOnce('unsupported')
            .mockImplementationOnce(async (el: any, value: string) => {
                expect(value).toBe('Intro // 原文尾部');
                el.innerText = value;
                return 'replaced';
            });
        restore2.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await vi.waitFor(() => expect(rich.innerText).toBe('Intro // 原文尾部'));

        // 局部恢复返回 stale 时中止恢复并保留当前内容与提示条
        editable.replaceEditableText.mockImplementationOnce(async (el: any, value: string) => {
            el.innerText = `Intro ${value}`;
            return 'replaced';
        });
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        const restoreStale = findTooltipButton(harness.tooltipRecords.at(-1).ui.mounted, 'restore');
        editable.replaceEditableText.mockResolvedValueOnce('stale');
        restoreStale.listeners.get('click')[0]({isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        await Promise.resolve();
        expect(rich.innerText).toBe('Intro 原文尾部\nTranslated tail');
        rich.innerText = 'Intro // 原文尾部';

        // replace 模式初始写入被编辑器拒绝时，降级到可复制译文预览卡
        harness.config.inputBoxTranslationOutputMode = 'replace';
        editable.replaceEditableText.mockResolvedValueOnce('unsupported');
        await harness.fakeDocument.emit('keydown', trustedKey({key: 'Enter', ctrlKey: true}));
        expect(findTooltipText(harness.tooltipRecords.at(-1).ui.mounted)).toContain('当前编辑器限制自动写入');
    });

    it('提示条在支持构造样式表时复用单一 CSSStyleSheet 并在 adoptedStyleSheets 只读时回退 style 节点', async () => {
        class MockCSSStyleSheet {
            css = '';
            replaceSync(text: string) { this.css = text; }
        }
        vi.stubGlobal('CSSStyleSheet', MockCSSStyleSheet);
        vi.resetModules();
        const {createInputTranslationTooltipController} = await import('@/src/features/input-translation/content/tooltipUi');
        const records: any[] = [];
        let throwOnAssign = false;
        const makeCreateUi = () => vi.fn(async (_ctx: unknown, options: any) => {
            const container = fakeElement('div');
            const appended: any[] = [];
            const adopted: unknown[] = [];
            const shadow: any = {
                ownerDocument: {createElement: (tag: string) => fakeElement(tag)},
                append: (node: any) => appended.push(node),
                appended,
            };
            Object.defineProperty(shadow, 'adoptedStyleSheets', {
                configurable: true,
                get: () => adopted,
                set: (value: unknown[]) => {
                    if (throwOnAssign) throw new Error('read-only');
                    adopted.length = 0;
                    adopted.push(...value);
                },
            });
            const ui: any = {
                shadow,
                shadowHost: fakeElement('div'),
                mounted: null,
                remove: vi.fn(),
                mount: vi.fn(() => { ui.mounted = options.onMount(container); }),
            };
            records.push({options, shadow, ui});
            return ui;
        });
        const target = fakeElement('input');
        const deps: any = {
            config: {uiLanguage: 'zh-CN', theme: 'light', animations: false},
            context: {isInvalid: false},
            document: {
                createElement: (tag: string) => fakeElement(tag),
                body: fakeElement('body'),
                documentElement: fakeElement('html'),
                defaultView: {getComputedStyle: () => ({backgroundColor: 'rgb(255,255,255)'}), addEventListener: vi.fn(), removeEventListener: vi.fn()},
            },
            createUi: makeCreateUi(),
            logger: {error: vi.fn()},
        };
        const controller = createInputTranslationTooltipController({
            deps, later: (cb) => cb(), isEnabled: () => true, getActiveRequestId: () => 1, onTooltipDetached: vi.fn(),
        });
        const abort = new AbortController();
        await controller.show(target, 'inputWriting.input.translating', 'info', 1, abort.signal);
        expect(records[0].options.css).toBe('');
        expect(records[0].shadow.adoptedStyleSheets).toHaveLength(1);
        const firstSheet = records[0].shadow.adoptedStyleSheets[0];
        controller.remove(1, true);

        await controller.show(target, 'inputWriting.input.translating', 'info', 1, abort.signal);
        expect(records[1].shadow.adoptedStyleSheets[0]).toBe(firstSheet);
        controller.remove(1, true);

        throwOnAssign = true;
        await controller.show(target, 'inputWriting.input.translating', 'info', 1, abort.signal);
        expect(records[2].shadow.appended).toHaveLength(1);
        expect(records[2].shadow.appended[0].tagName).toBe('STYLE');
        controller.remove(1, true);

        const origCreateUi = deps.createUi;
        deps.createUi = vi.fn(async (_ctx: unknown, options: any) => {
            const container = fakeElement('div');
            const appended: any[] = [];
            const shadow: any = {
                ownerDocument: {createElement: (tag: string) => fakeElement(tag)},
                append: (node: any) => appended.push(node),
                appended,
            };
            const ui: any = {
                shadow,
                shadowHost: fakeElement('div'),
                mounted: null,
                remove: vi.fn(),
                mount: vi.fn(() => { ui.mounted = options.onMount(container); }),
            };
            records.push({options, shadow, ui});
            return ui;
        });
        await controller.show(target, 'inputWriting.input.translating', 'info', 1, abort.signal);
        expect(records[3].shadow.appended).toHaveLength(1);
        expect(records[3].shadow.appended[0].tagName).toBe('STYLE');
        controller.remove(1, true);
        deps.createUi = origCreateUi;
    });

    it('preserves caret position when cleaning triple-trigger symbols in the middle of an input', async () => {
        const h = mountHarness({
            config: {
                inputBoxTranslationTrigger: 'triple_space',
                inputBoxTranslationTarget: 'en',
                inputBoxTranslationInterval: 500,
            },
        });
        const input = fakeElement('input');
        input.value = 'hello world';
        input.selectionStart = 5;
        input.selectionEnd = 5;
        input.setSelectionRange = (start: number, end: number) => {
            input.selectionStart = start;
            input.selectionEnd = end;
        };
        h.fakeDocument.activeElement = input;

        // Simulate 3 spaces typed at offset 5 (in the middle of "hello world")
        await h.fakeDocument.emit('keydown', trustedKey({key: ' ', code: 'Space'}));
        input.value = 'hello  world';
        input.selectionStart = input.selectionEnd = 6;
        await h.fakeDocument.emit('input', {target: input});

        await h.fakeDocument.emit('keydown', trustedKey({key: ' ', code: 'Space'}));
        input.value = 'hello   world';
        input.selectionStart = input.selectionEnd = 7;
        await h.fakeDocument.emit('input', {target: input});

        h.sendMessage.mockResolvedValueOnce({success: false, error: 'boom'});
        await h.fakeDocument.emit('keydown', trustedKey({key: ' ', code: 'Space'}));
        await Promise.resolve();
        await Promise.resolve();

        expect(input.value).toBe('hello world');
        expect(input.selectionStart).toBe(5);
        expect(input.selectionEnd).toBe(5);
        h.controller.abort();
    });

    it('aborts triple-trigger cleanup without modifying input when site becomes disabled while canceling prior session', async () => {
        let siteDisabled = false;
        let translateCalls = 0;
        const records: any[] = [];
        const baseCreateUi = createUiFactory(records);
        const h = mountHarness({
            config: {inputBoxTranslationTrigger: 'triple_equal'},
            isSiteDisabled: () => siteDisabled,
            sendMessage: async () => {
                translateCalls += 1;
                return new Promise(() => {});
            },
            createUi: async (ctx: unknown, options: unknown) => {
                const ui = await baseCreateUi(ctx, options);
                const origRemove = ui.remove;
                ui.remove = vi.fn((...args: unknown[]) => {
                    siteDisabled = true;
                    return origRemove(...args);
                });
                return ui;
            },
        });
        const first = fakeElement('textarea');
        first.value = 'First';
        first.selectionStart = first.selectionEnd = first.value.length;
        const second = fakeElement('textarea');
        second.value = 'Second';
        second.selectionStart = second.selectionEnd = second.value.length;
        const key = () => trustedKey({key: '=', code: 'Equal'});

        h.fakeDocument.activeElement = first;
        for (let i = 0; i < 2; i += 1) {
            await h.fakeDocument.emit('keydown', key());
            first.value += '=';
            first.selectionStart = first.selectionEnd = first.value.length;
            await h.fakeDocument.emit('input', {target: first});
        }
        const firstRun = h.fakeDocument.emit('keydown', key());
        await vi.waitFor(() => expect(records).toHaveLength(1));
        expect(translateCalls).toBe(1);

        h.fakeDocument.activeElement = second;
        for (let i = 0; i < 2; i += 1) {
            await h.fakeDocument.emit('keydown', key());
            second.value += '=';
            second.selectionStart = second.selectionEnd = second.value.length;
            await h.fakeDocument.emit('input', {target: second});
        }
        await h.fakeDocument.emit('keydown', key());

        expect(second.value).toBe('Second==');
        expect(translateCalls).toBe(1);
        h.controller.abort();
        await firstRun;
    });
});
