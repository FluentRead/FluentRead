import {parseHTML} from 'linkedom';
import { describe, expect, it } from 'vitest';
import {
    DEFAULT_INPUT_BOX_TRANSLATION_INTERVAL,
    INPUT_BOX_TRANSLATION_INTERVAL_STEP,
    MAX_INPUT_BOX_TRANSLATION_PROMPT_LENGTH,
    isInputBoxTranslationAIService,
    isInputBoxTranslationConfiguredEnabled,
    normalizeInputBoxTranslationPrompt,
    normalizeInputBoxTranslationService,
    parseCustomInputBoxTranslationHotkey,
    supportsInputBoxTranslationPrompt,
} from '@/src/core/config/inputTranslation';
import {
    EMAIL_COMPOSE_BOUNDARY_SELECTOR,
    canCommitInputBoxTranslation,
    findEmailComposeBoundary,
    getDeepActiveElement,
    getInputBoxSelection,
    getInputBoxText,
    getInputBoxValueAfterInsertion,
    getInputBoxValueSnapshot,
    isCaretInOrAfterEmailBoundary,
    isImeProcessedKeyEvent,
    normalizeEditableText,
    normalizeInputBoxTranslationInterval,
    isEditableHost,
    isFormControl,
    isInputElement,
    matchesInputBoxTrigger,
    matchInsertedControlTriggerSymbol,
    matchInsertedEditableTriggerSymbol,
    removeInsertedTriggerSymbols,
    resolveInputBoxTriggerSymbol,
    resolveInputTarget,
    serializeEditableFragmentText,
    shouldAllowTripleTriggerContext,
} from '@/src/features/input-translation/content/inputBox';

function keyEvent(key: string, code: string, shiftKey = false, keyCode = 0): KeyboardEvent {
    return { key, code, shiftKey, keyCode } as KeyboardEvent;
}

function fakeElement(
    tagName: string,
    attributes: Record<string, string> = {},
    matches: {closest?: string; placeholder?: boolean} = {},
): HTMLElement {
    return {
        tagName,
        getAttribute(name: string) {
            return attributes[name] ?? null;
        },
        closest(selector: string) {
            return matches.closest && selector.includes(matches.closest) ? {} : null;
        },
        querySelector(selector: string) {
            return matches.placeholder && selector.includes('data-slate-placeholder') ? {} : null;
        },
        isContentEditable: false,
        value: '',
        textContent: '',
        innerText: '',
        type: 'text',
    } as unknown as HTMLElement;
}

describe('输入框快捷键', () => {
    it('兼容浏览器的 Space、Equal 和 Minus 按键值、全角符号、小键盘与 IME 过程键', () => {
        expect(matchesInputBoxTrigger(keyEvent(' ', 'Space'), 'triple_space')).toBe(true);
        expect(matchesInputBoxTrigger(keyEvent('\u3000', 'Space'), 'triple_space')).toBe(true);
        expect(matchesInputBoxTrigger(keyEvent('x', 'KeyX'), 'triple_space')).toBe(false);
        expect(matchesInputBoxTrigger(keyEvent('=', 'Equal'), 'triple_equal')).toBe(true);
        expect(matchesInputBoxTrigger(keyEvent('＝', 'Equal'), 'triple_equal')).toBe(true);
        expect(matchesInputBoxTrigger(keyEvent('Process', 'Equal', false, 229), 'triple_equal')).toBe(true);
        expect(matchesInputBoxTrigger(keyEvent('Process', 'NumpadEqual', false, 229), 'triple_equal')).toBe(true);
        expect(matchesInputBoxTrigger(keyEvent('+', 'Equal', true), 'triple_equal')).toBe(false);
        expect(matchesInputBoxTrigger(keyEvent('-', 'Minus'), 'triple_dash')).toBe(true);
        expect(matchesInputBoxTrigger(keyEvent('－', 'Minus'), 'triple_dash')).toBe(true);
        expect(matchesInputBoxTrigger(keyEvent('Process', 'Minus', false, 229), 'triple_dash')).toBe(true);
        expect(matchesInputBoxTrigger(keyEvent('Process', 'NumpadSubtract', false, 229), 'triple_dash')).toBe(true);
        expect(matchesInputBoxTrigger(keyEvent('_', 'Minus', true), 'triple_dash')).toBe(false);

        expect(isImeProcessedKeyEvent(keyEvent('Process', 'Equal', false, 229))).toBe(true);
        expect(isImeProcessedKeyEvent(keyEvent('Process', 'Equal', false, 0))).toBe(true);
        expect(isImeProcessedKeyEvent(keyEvent('Unidentified', '', false, 0))).toBe(true);
        expect(isImeProcessedKeyEvent(keyEvent('=', 'Equal', false, 187))).toBe(false);

        expect(resolveInputBoxTriggerSymbol(keyEvent('＝', 'Equal'), 'triple_equal')).toBe('＝');
        expect(resolveInputBoxTriggerSymbol(keyEvent('Process', 'Equal'), 'triple_equal')).toBe('=');
        expect(resolveInputBoxTriggerSymbol(keyEvent('－', 'Minus'), 'triple_dash')).toBe('－');
        expect(resolveInputBoxTriggerSymbol(keyEvent('\u3000', 'Space'), 'triple_space')).toBe('\u3000');

        expect(matchInsertedControlTriggerSymbol('你好', {start: 2, end: 2}, '你好=', {start: 3, end: 3}, 'triple_equal')).toBe('=');
        expect(matchInsertedControlTriggerSymbol('你好', {start: 2, end: 2}, '你好＝', {start: 3, end: 3}, 'triple_equal')).toBe('＝');
        expect(matchInsertedControlTriggerSymbol('你好', {start: 2, end: 2}, '你好－', {start: 3, end: 3}, 'triple_dash')).toBe('－');
        expect(matchInsertedControlTriggerSymbol('你好', {start: 2, end: 2}, '你好——', {start: 4, end: 4}, 'triple_dash')).toBeNull();
        expect(matchInsertedControlTriggerSymbol('你好', {start: 2, end: 2}, '你好=', {start: 1, end: 1}, 'triple_equal')).toBeNull();
        expect(matchInsertedControlTriggerSymbol('你好', {start: 2, end: 2}, '你好=', null, 'triple_equal')).toBeNull();

        expect(matchInsertedEditableTriggerSymbol({text: '你好', caret: 2}, {text: '你好=', caret: 3}, 'triple_equal')).toBe('=');
        expect(matchInsertedEditableTriggerSymbol({text: '你好', caret: 2}, {text: '你好＝', caret: 3}, 'triple_equal')).toBe('＝');
        expect(matchInsertedEditableTriggerSymbol({text: '你好', caret: 2}, {text: '你好－', caret: 3}, 'triple_dash')).toBe('－');
        expect(matchInsertedEditableTriggerSymbol({text: '你好', caret: 2}, {text: '你好=', caret: 2}, 'triple_equal')).toBeNull();
        expect(matchInsertedEditableTriggerSymbol({text: '你好', caret: 2}, null, 'triple_equal')).toBeNull();
    });

    it('识别非敏感输入、纯文本与富文本编辑宿主，并拒绝密码、只读和代码编辑器', () => {
        expect(isInputElement(null)).toBe(false);
        expect(isInputElement({ ...fakeElement('INPUT'), disabled: true } as unknown as HTMLElement)).toBe(false);
        expect(isInputElement(fakeElement('DIV', { contenteditable: 'plaintext-only' }))).toBe(true);
        expect(isInputElement(fakeElement('INPUT'))).toBe(true);
        expect(isInputElement(fakeElement('TEXTAREA'))).toBe(true);
        expect(isInputElement({ ...fakeElement('INPUT'), type: 'password' } as unknown as HTMLElement)).toBe(false);
        expect(isInputElement({ ...fakeElement('INPUT'), type: 'PASSWORD' } as unknown as HTMLElement)).toBe(false);
        for (const value of ['true', 'TRUE', '']) {
            expect(isInputElement(fakeElement('DIV', { contenteditable: value }))).toBe(true);
        }
        expect(isInputElement(fakeElement('DIV', { contenteditable: 'false' }))).toBe(false);
        expect(isInputElement(fakeElement('DIV', { contenteditable: 'true', 'aria-readonly': 'true' }))).toBe(false);
        expect(isInputElement(fakeElement('DIV', { contenteditable: 'true', 'aria-disabled': 'true' }))).toBe(false);
        expect(isInputElement(fakeElement('DIV', { contenteditable: 'true' }, {closest: '.cm-content'}))).toBe(false);
        expect(isInputElement(fakeElement('DIV', { contenteditable: 'true' }, {closest: '.monaco-editor'}))).toBe(false);
        expect(isInputElement({ ...fakeElement('INPUT'), type: 'button' } as unknown as HTMLElement)).toBe(false);
        expect(isInputElement({ ...fakeElement('TEXTAREA'), readOnly: true } as unknown as HTMLElement)).toBe(false);
        expect(isInputElement(fakeElement('DIV'))).toBe(false);
        expect(isEditableHost(fakeElement('TEXTAREA'))).toBe(false);
        expect(isFormControl(fakeElement('TEXTAREA'))).toBe(true);
        expect(isFormControl(fakeElement('DIV', { contenteditable: 'true' }))).toBe(false);
    });

    it('编辑宿主原文剔除零宽占位与 Slate 占位提示，并统一不换行空格', () => {
        expect(normalizeEditableText('a\u00A0b\u200B\uFEFFc')).toBe('a bc');
        expect(getInputBoxText({
            ...fakeElement('DIV', { contenteditable: 'true' }),
            innerText: 'Hello\u00A0world\uFEFF\n',
        } as unknown as HTMLElement)).toBe('Hello world\n');
        expect(getInputBoxText({
            ...fakeElement('DIV', { contenteditable: 'true' }, {placeholder: true}),
            innerText: 'Message #general',
        } as unknown as HTMLElement)).toBe('');
    });

    it('继承 fieldset 禁用状态的控件保持原文，legend 中可用控件仍可参与翻译', () => {
        const input = {...fakeElement('INPUT'), disabled: false, matches: (selector: string) => selector === ':disabled'} as unknown as HTMLElement;
        expect(isInputElement(input)).toBe(false);
        const textarea = {...input, tagName: 'TEXTAREA'} as HTMLElement;
        expect(isInputElement(textarea)).toBe(false);
        const legendInput = {...input, matches: () => false} as unknown as HTMLElement;
        expect(isInputElement(legendInput)).toBe(true);
    });

    it.each(['INPUT', 'TEXTAREA'])('%s 带自身 ARIA 禁用或只读状态时不参与翻译', tag => {
        for (const name of ['aria-disabled', 'aria-readonly']) {
            expect(isInputElement(fakeElement(tag, {[name]: 'true'}))).toBe(false);
            expect(isInputElement(fakeElement(tag, {[name]: 'false'}))).toBe(true);
        }
    });

    it('祖先 ARIA 禁用涵盖控件与编辑宿主，包括 Shadow DOM 的宿主', () => {
        const {document} = parseHTML('<section aria-disabled="true"><input type="text"><div contenteditable="true"></div><div id="shadow"></div></section>');
        const input = document.querySelector('input') as unknown as HTMLElement;
        const editable = document.querySelector('[contenteditable]') as unknown as HTMLElement;
        const shadow = document.querySelector('#shadow')!.attachShadow({mode: 'open'});
        shadow.innerHTML = '<textarea></textarea>';
        const textarea = shadow.querySelector('textarea') as unknown as HTMLElement;
        expect(isInputElement(input)).toBe(false);
        expect(isEditableHost(editable)).toBe(false);
        expect(isInputElement(textarea)).toBe(false);
        document.querySelector('section')!.setAttribute('aria-disabled', 'false');
        expect(isInputElement(input)).toBe(true);
        expect(isInputElement(editable)).toBe(true);
        expect(isInputElement(textarea)).toBe(true);
    });

    it('能穿透开放 Shadow DOM 获取真实焦点，但仍拒绝其中的密码框', () => {
        const inner = {...fakeElement('INPUT'), type: 'password'} as unknown as HTMLElement;
        const host = {
            ...fakeElement('DIV'),
            shadowRoot: { activeElement: inner },
        } as unknown as Element;

        expect(getDeepActiveElement({ activeElement: host } as Document)).toBe(inner);
        expect(isInputElement(getDeepActiveElement({activeElement: host} as Document))).toBe(false);
        expect(matchesInputBoxTrigger(keyEvent('x', 'KeyX'), 'unknown' as never)).toBe(false);
    });

    it('只移除本次插入的触发符号（含全角与 IME 三连提交）并保留真实输入内容', () => {
        expect(removeInsertedTriggerSymbols('Hello===', 'triple_equal', 5)).toBe('Hello=');
        expect(removeInsertedTriggerSymbols('你好===', 'triple_equal', 2, 3)).toBe('你好');
        expect(removeInsertedTriggerSymbols('你好＝＝＝', 'triple_equal', 2, 3)).toBe('你好');
        expect(removeInsertedTriggerSymbols('你好=＝=', 'triple_equal', 2, 3)).toBe('你好');
        expect(removeInsertedTriggerSymbols('你好－－－', 'triple_dash', 2, 3)).toBe('你好');
        expect(removeInsertedTriggerSymbols('你好==', 'triple_equal', 2, 3)).toBe('你好==');
        expect(removeInsertedTriggerSymbols('a==b==', 'triple_equal', 1)).toBe('ab==');
        expect(removeInsertedTriggerSymbols('a  b', 'triple_space', 1)).toBe('ab');
        expect(removeInsertedTriggerSymbols('a--b', 'triple_dash', 1)).toBe('ab');
        expect(getInputBoxText({ ...fakeElement('DIV'), innerText: ' Hello world ' } as unknown as HTMLElement)).toBe(' Hello world ');
        expect(getInputBoxText({ ...fakeElement('DIV'), textContent: ' Text fallback ' } as unknown as HTMLElement)).toBe(' Text fallback ');
        expect(getInputBoxText(fakeElement('DIV'))).toBe('');
    });

    it('根据选区计算触发键插入位置并规范化相邻间隔', () => {
        expect(getInputBoxValueAfterInsertion('a=b', {start: 1, end: 1}, '=')).toEqual({
            value: 'a==b',
            selection: {start: 2, end: 2},
        });
        expect(normalizeInputBoxTranslationInterval(undefined)).toBe(DEFAULT_INPUT_BOX_TRANSLATION_INTERVAL);
        expect(DEFAULT_INPUT_BOX_TRANSLATION_INTERVAL).toBe(600);
        expect(INPUT_BOX_TRANSLATION_INTERVAL_STEP).toBe(50);
        expect(normalizeInputBoxTranslationInterval(199.9)).toBe(200);
        expect(normalizeInputBoxTranslationInterval(2500)).toBe(2000);
        expect(getInputBoxValueAfterInsertion('abc', {start: -3, end: 99}, '=')).toEqual({
            value: '=',
            selection: {start: 1, end: 1},
        });
    });

    it('选区读取只服务原生输入控件，编辑宿主交给光标文本度量', () => {
        expect(getInputBoxSelection(fakeElement('DIV', {contenteditable: 'plaintext-only'}))).toBeNull();
        expect(getInputBoxSelection(fakeElement('DIV', {contenteditable: 'true'}))).toBeNull();
        expect(getInputBoxSelection({...fakeElement('TEXTAREA'), value: 'abc', selectionStart: 1, selectionEnd: 2} as HTMLTextAreaElement)).toEqual({start: 1, end: 2});
        expect(getInputBoxSelection({...fakeElement('TEXTAREA'), value: 'abc', selectionStart: 1} as HTMLTextAreaElement)).toEqual({start: 1, end: 1});
        expect(getInputBoxSelection({...fakeElement('INPUT'), selectionStart: 0, selectionEnd: null} as HTMLInputElement)).toBeNull();
    });

    it('覆盖无效触发区间与输入框选区缺省分支', () => {
        expect(removeInsertedTriggerSymbols('abc', 'unknown', 0)).toBe('abc');
        expect(removeInsertedTriggerSymbols('abc', 'triple_equal', 0, 0)).toBe('abc');
        expect(removeInsertedTriggerSymbols('abc', 'triple_equal', 1)).toBe('abc');
        expect(getInputBoxSelection(fakeElement('INPUT'))).toEqual({start: 0, end: 0});
        const unavailable = fakeElement('INPUT') as any;
        unavailable.selectionStart = null;
        unavailable.selectionEnd = null;
        expect(getInputBoxSelection(unavailable)).toBeNull();
    });

    it('用原始值快照检测翻译期间的用户编辑', () => {
        const input = { ...fakeElement('INPUT'), value: 'Hello  ' } as unknown as HTMLElement;
        expect(getInputBoxValueSnapshot(input)).toBe('Hello  ');
        expect(getInputBoxText(input)).toBe('Hello  ');

        const contentEditable = {
            ...fakeElement('DIV', { contenteditable: 'true' }),
            innerText: ' Hello\n',
        } as unknown as HTMLElement;
        expect(getInputBoxValueSnapshot(contentEditable)).toBe(' Hello\n');
        expect(getInputBoxValueSnapshot({ ...fakeElement('DIV'), textContent: 'raw text' } as unknown as HTMLElement)).toBe('raw text');
        expect(getInputBoxValueSnapshot(fakeElement('DIV'))).toBe('');
    });

    it('富文本快照使用归一化纯文本，容忍拼写检查、Grammarly 和框架属性抖动并仍检测真实文本变化', () => {
        const {document} = parseHTML('<html><body><div contenteditable="true"><p><b>Hello</b> world</p></div></body></html>');
        const element = document.querySelector<HTMLElement>('[contenteditable]')!;
        const initial = getInputBoxValueSnapshot(element);
        expect(initial).toBe('Hello world');

        // 模拟 Grammarly / spellcheck / React 属性和包裹节点变化：纯文本不变，快照保持稳定
        element.innerHTML = '<p><span data-grammarly-id="1" spellcheck="false">Hello</span>\u200B\u00A0world</p>';
        expect(getInputBoxValueSnapshot(element)).toBe(initial);

        // 真实文本变化立即被检测到
        element.innerHTML = '<p>Hello edited</p>';
        expect(getInputBoxValueSnapshot(element)).toBe('Hello edited');
        expect(getInputBoxValueSnapshot(element)).not.toBe(initial);

        element.innerHTML = '';
        expect(getInputBoxValueSnapshot(element)).toBe('');
    });

    it('拦截 tel/url/email、敏感 autocomplete/inputmode、单字符 OTP、CSS 掩码、inert 与代码编辑器隐藏 textarea', () => {
        // 收紧 TEXT_INPUT_TYPES：拒绝 tel/url/email，保留 text/search
        for (const blockedType of ['tel', 'url', 'email', 'password', 'number', 'button']) {
            expect(isInputElement({...fakeElement('INPUT'), type: blockedType} as unknown as HTMLElement)).toBe(false);
        }
        for (const allowedType of ['text', 'search']) {
            expect(isInputElement({...fakeElement('INPUT'), type: allowedType} as unknown as HTMLElement)).toBe(true);
        }

        // 敏感 autocomplete（支持多词 token）
        for (const ac of ['one-time-code', 'current-password', 'new-password', 'section-pay cc-number', 'cc-csc', 'webauthn username']) {
            expect(isInputElement(fakeElement('INPUT', {autocomplete: ac}))).toBe(false);
        }
        expect(isInputElement(fakeElement('INPUT', {autocomplete: 'off'}))).toBe(true);

        // 敏感 inputmode
        for (const mode of ['numeric', 'decimal', 'tel']) {
            expect(isInputElement(fakeElement('INPUT', {inputmode: mode}))).toBe(false);
            expect(isInputElement(fakeElement('DIV', {contenteditable: 'true', inputmode: mode}))).toBe(false);
        }
        expect(isInputElement(fakeElement('INPUT', {inputmode: 'text'}))).toBe(true);

        // 单字符 OTP 输入框
        expect(isInputElement(fakeElement('INPUT', {maxlength: '1'}))).toBe(false);
        expect(isInputElement({...fakeElement('INPUT'), maxLength: 1} as unknown as HTMLElement)).toBe(false);
        expect(isInputElement(fakeElement('INPUT', {maxlength: '6'}))).toBe(true);

        // CSS -webkit-text-security 掩码（含 getPropertyValue 与 webkitTextSecurity 属性和异常兜底）
        const maskedWithProp = {
            ...fakeElement('INPUT'),
            ownerDocument: {
                defaultView: {
                    getComputedStyle: () => ({getPropertyValue: () => 'disc'}),
                },
            },
        } as unknown as HTMLElement;
        expect(isInputElement(maskedWithProp)).toBe(false);

        const maskedWithCamel = {
            ...fakeElement('INPUT'),
            ownerDocument: {
                defaultView: {
                    getComputedStyle: () => ({webkitTextSecurity: 'circle'}),
                },
            },
        } as unknown as HTMLElement;
        expect(isInputElement(maskedWithCamel)).toBe(false);

        const unmasked = {
            ...fakeElement('INPUT'),
            ownerDocument: {
                defaultView: {
                    getComputedStyle: () => ({getPropertyValue: () => 'none'}),
                },
            },
        } as unknown as HTMLElement;
        expect(isInputElement(unmasked)).toBe(true);

        const emptyMaskStyle = {
            ...fakeElement('INPUT'),
            ownerDocument: {
                defaultView: {
                    getComputedStyle: () => ({}),
                },
            },
        } as unknown as HTMLElement;
        expect(isInputElement(emptyMaskStyle)).toBe(true);

        const throwingStyle = {
            ...fakeElement('INPUT'),
            ownerDocument: {
                defaultView: {
                    getComputedStyle: () => { throw new Error('jsdom unsupported'); },
                },
            },
        } as unknown as HTMLElement;
        expect(isInputElement(throwingStyle)).toBe(true);

        // search 类型跳过 -webkit-text-security 检测
        expect(isInputElement({...maskedWithProp, type: 'search'} as unknown as HTMLElement)).toBe(true);

        // inert 祖先（含跨 Shadow DOM 边界）
        const {document: inertDoc} = parseHTML('<div inert><input type="text"><div id="sh"></div></div>');
        expect(isInputElement(inertDoc.querySelector('input') as unknown as HTMLElement)).toBe(false);
        const inertShadow = inertDoc.querySelector('#sh')!.attachShadow({mode: 'open'});
        inertShadow.innerHTML = '<textarea></textarea><div contenteditable="true"></div>';
        expect(isInputElement(inertShadow.querySelector('textarea') as unknown as HTMLElement)).toBe(false);
        expect(isInputElement(inertShadow.querySelector('[contenteditable]') as unknown as HTMLElement)).toBe(false);
        expect(isInputElement(fakeElement('INPUT', {inert: ''}))).toBe(false);

        // 代码编辑器隐藏 textarea（含 Monaco/Ace/CodeMirror 5 及跨 Shadow DOM 宿主）
        const {document: codeDoc} = parseHTML('<div class="monaco-editor"><textarea></textarea><div id="shadow-code"></div></div><div class="ace_editor"><textarea></textarea></div><div class="CodeMirror"><textarea></textarea></div>');
        for (const ta of Array.from(codeDoc.querySelectorAll('textarea'))) {
            expect(isInputElement(ta as unknown as HTMLElement)).toBe(false);
        }
        const codeShadow = codeDoc.querySelector('#shadow-code')!.attachShadow({mode: 'open'});
        codeShadow.innerHTML = '<textarea></textarea>';
        expect(isInputElement(codeShadow.querySelector('textarea') as unknown as HTMLElement)).toBe(false);

        // 排除 FluentRead 自身 UI（含开放 Shadow DOM 内的写作助手面板和语言搜索框）
        const {document: uiDoc} = parseHTML('<div data-fluent-read-ui="writing-assistant"><input type="text"><textarea></textarea><div contenteditable="true"><span id="inner-ui">x</span></div><div id="ui-shadow"></div></div>');
        expect(isInputElement(uiDoc.querySelector('input') as unknown as HTMLElement)).toBe(false);
        expect(isInputElement(uiDoc.querySelector('textarea') as unknown as HTMLElement)).toBe(false);
        expect(isEditableHost(uiDoc.querySelector('[contenteditable]') as unknown as HTMLElement)).toBe(false);
        expect(resolveInputTarget(uiDoc.getElementById('inner-ui') as unknown as Element)).toBeNull();
        const uiShadow = uiDoc.querySelector('#ui-shadow')!.attachShadow({mode: 'open'});
        uiShadow.innerHTML = '<input type="search"><textarea></textarea><div contenteditable="true"></div>';
        expect(isInputElement(uiShadow.querySelector('input') as unknown as HTMLElement)).toBe(false);
        expect(isInputElement(uiShadow.querySelector('textarea') as unknown as HTMLElement)).toBe(false);
        expect(isInputElement(uiShadow.querySelector('[contenteditable]') as unknown as HTMLElement)).toBe(false);
    });

    it('支持同源 iframe 深层焦点、designMode 文档、contenteditable="false" 孤岛及多块 Slate/CKEditor 占位处理', () => {
        // 同源 iframe 与跨域 iframe 异常保护
        const innerInput = fakeElement('INPUT');
        const iframeDoc = {activeElement: innerInput} as unknown as Document;
        const sameOriginIframe = {...fakeElement('IFRAME'), contentDocument: iframeDoc} as unknown as Element;
        expect(getDeepActiveElement({activeElement: sameOriginIframe} as Document)).toBe(innerInput);

        const nullDocIframe = {...fakeElement('IFRAME'), contentDocument: null} as unknown as Element;
        expect(getDeepActiveElement({activeElement: nullDocIframe} as Document)).toBe(nullDocIframe);

        const crossOriginIframe = {
            ...fakeElement('IFRAME'),
            get contentDocument() { throw new Error('SecurityError'); },
        } as unknown as Element;
        expect(getDeepActiveElement({activeElement: crossOriginIframe} as Document)).toBe(crossOriginIframe);

        // designMode === 'on'
        const {document: dmDoc} = parseHTML('<html><body><p id="p">Hello</p><div contenteditable="false"><span id="island">no</span></div></body></html>');
        (dmDoc as unknown as {designMode: string}).designMode = 'on';
        expect(isEditableHost(dmDoc.body as unknown as Element)).toBe(true);
        expect(isEditableHost(dmDoc.documentElement as unknown as Element)).toBe(true);
        expect(isEditableHost(dmDoc.getElementById('p') as unknown as Element)).toBe(false);
        expect(isInputElement(dmDoc.body as unknown as Element)).toBe(true);
        expect(resolveInputTarget(dmDoc.getElementById('p') as unknown as Element)).toBe(dmDoc.body);
        expect(resolveInputTarget(dmDoc.getElementById('island') as unknown as Element)).toBeNull();
        expect(resolveInputTarget(null)).toBeNull();

        // 未知 contenteditable 值（既非 false 也非合法值）继续向上查找外层编辑宿主
        const {document: unknownAttrDoc} = parseHTML('<div contenteditable="true" id="outerCe"><span contenteditable="inherit" id="inheritSpan">ok</span></div>');
        expect(resolveInputTarget(unknownAttrDoc.getElementById('inheritSpan') as unknown as Element)).toBe(unknownAttrDoc.getElementById('outerCe'));

        // designMode 文档无 body 时回退到元素自身
        const bodylessDoc = {designMode: 'on', body: null} as unknown as Document;
        const bodylessEl = {...fakeElement('DIV'), ownerDocument: bodylessDoc} as unknown as HTMLElement;
        expect(resolveInputTarget(bodylessEl)).toBe(bodylessEl);

        // contenteditable 嵌套与 contenteditable="false" 孤岛
        const {document: nestDoc} = parseHTML(
            '<div contenteditable="true" id="outer"><span id="child">ok</span><div contenteditable="false" id="off"><b id="offChild">x</b><div contenteditable="true" id="inner"><i id="innerChild">y</i></div></div></div><div id="plain"></div>',
        );
        expect(resolveInputTarget(nestDoc.getElementById('child') as unknown as Element)).toBe(nestDoc.getElementById('outer'));
        expect(resolveInputTarget(nestDoc.getElementById('offChild') as unknown as Element)).toBeNull();
        expect(resolveInputTarget(nestDoc.getElementById('innerChild') as unknown as Element)).toBe(nestDoc.getElementById('inner'));
        expect(resolveInputTarget(nestDoc.getElementById('plain') as unknown as Element)).toBeNull();

        // 表单控件通过 resolveInputTarget
        expect(resolveInputTarget(fakeElement('INPUT'))).not.toBeNull();
        expect(resolveInputTarget({...fakeElement('INPUT'), type: 'password'} as unknown as Element)).toBeNull();

        // 嵌套的无效 contenteditable（在代码编辑器内）被 resolveInputTarget 拒绝
        const {document: invalidCeDoc} = parseHTML('<div class="monaco-editor"><div contenteditable="true"><span id="in-code">x</span></div></div>');
        expect(resolveInputTarget(invalidCeDoc.getElementById('in-code') as unknown as Element)).toBeNull();

        // designMode 中含 inert body 被拒绝
        (dmDoc.body as unknown as Element).setAttribute('inert', '');
        expect(resolveInputTarget(dmDoc.getElementById('p') as unknown as Element)).toBeNull();

        // Slate 占位仅在剥离后为空时返回空串；兄弟块含真实正文时保留正文
        const {document: slateDoc} = parseHTML(
            '<div id="empty" contenteditable="true"><p><span data-slate-placeholder="true">Message #general</span></p></div>'
            + '<div id="filled" contenteditable="true"><p>Hello world</p><p><span data-slate-placeholder="true">Type / for commands</span></p></div>'
            + '<div id="ck" contenteditable="true"><p class="ck-placeholder" data-placeholder="Type here">   </p></div>'
            + '<div id="dp" contenteditable="true" data-placeholder="Write">  </div>',
        );
        expect(getInputBoxText(slateDoc.getElementById('empty') as unknown as HTMLElement)).toBe('');
        expect(getInputBoxText(slateDoc.getElementById('filled') as unknown as HTMLElement).trim()).toBe('Hello world');
        expect(getInputBoxText(slateDoc.getElementById('ck') as unknown as HTMLElement)).toBe('');
        expect(getInputBoxText(slateDoc.getElementById('dp') as unknown as HTMLElement)).toBe('');
    });

    it('覆盖 core/inputTranslation 新增配置规范化、提示词长度截断、热路径快捷键缓存淘汰与组合 AI 能力判定', () => {
        // 提示词长度上限截断（含 UTF-16 代理对边界安全）
        const longPrompt = 'a'.repeat(MAX_INPUT_BOX_TRANSLATION_PROMPT_LENGTH + 100);
        expect(normalizeInputBoxTranslationPrompt(longPrompt).length).toBe(MAX_INPUT_BOX_TRANSLATION_PROMPT_LENGTH);
        const emojiBoundary = `${'a'.repeat(MAX_INPUT_BOX_TRANSLATION_PROMPT_LENGTH - 1)}😀tail`;
        expect(normalizeInputBoxTranslationPrompt(emojiBoundary).length).toBe(MAX_INPUT_BOX_TRANSLATION_PROMPT_LENGTH - 1);

        // 统一启用判定
        expect(isInputBoxTranslationConfiguredEnabled(undefined, '')).toBe(false);
        expect(isInputBoxTranslationConfiguredEnabled('disabled', '')).toBe(false);
        expect(isInputBoxTranslationConfiguredEnabled('ctrl_enter')).toBe(true);
        expect(isInputBoxTranslationConfiguredEnabled('custom', '')).toBe(false);
        expect(isInputBoxTranslationConfiguredEnabled('custom', 'Alt+Enter')).toBe(true);

        // 快捷键解析缓存命中与超出上限（32）淘汰
        expect(parseCustomInputBoxTranslationHotkey('   ')).toBeNull();
        expect(parseCustomInputBoxTranslationHotkey('Ctrl+Alt+A')).not.toBeNull();
        expect(parseCustomInputBoxTranslationHotkey('Ctrl+Alt+A')).not.toBeNull();
        for (let code = 65; code <= 90; code += 1) {
            const letter = String.fromCharCode(code);
            expect(parseCustomInputBoxTranslationHotkey(`Alt+${letter}`)).not.toBeNull();
            expect(parseCustomInputBoxTranslationHotkey(`Ctrl+${letter}`)).not.toBeNull();
        }

        // 组合服务 AI 超时与提示词支持判定
        const compositeProviders = [
            {id: 'composite:ai', name: 'AI组合', strategy: 'sequential' as const, services: ['google', 'deepseek'], timeoutMs: 12_000},
            {id: 'composite:mt', name: '机器组合', strategy: 'sequential' as const, services: ['google', 'microsoft'], timeoutMs: 12_000},
        ];
        expect(isInputBoxTranslationAIService('deepseek')).toBe(true);
        expect(isInputBoxTranslationAIService('microsoft')).toBe(false);
        expect(isInputBoxTranslationAIService('composite:ai', compositeProviders)).toBe(true);
        expect(isInputBoxTranslationAIService('composite:ai', compositeProviders, ['deepseek'])).toBe(false);
        expect(isInputBoxTranslationAIService('composite:mt', compositeProviders)).toBe(false);
        expect(isInputBoxTranslationAIService('composite:missing', compositeProviders)).toBe(false);

        expect(supportsInputBoxTranslationPrompt('composite:ai')).toBe(false);
        expect(supportsInputBoxTranslationPrompt('composite:ai', '', {compositeTranslationProviders: compositeProviders})).toBe(true);
        expect(supportsInputBoxTranslationPrompt('composite:mt', '', {compositeTranslationProviders: compositeProviders})).toBe(false);
        expect(normalizeInputBoxTranslationService('composite:ai', [], compositeProviders)).toBe('composite:ai');
        expect(normalizeInputBoxTranslationService('composite:missing', [], compositeProviders)).toBe('');
    });

    it('禁用后即使恢复启用，旧 feature signal 的结果仍不可落地', () => {
        const controller = new AbortController();
        controller.abort();

        expect(canCommitInputBoxTranslation({
            signal: controller.signal,
            expectedValue: 'Hello',
            currentValue: 'Hello',
            expectedConfigGeneration: 0,
            currentConfigGeneration: 0,
            isEnabled: true,
            isSiteDisabled: false,
        })).toBe(false);
    });

    it('用户在请求期间编辑输入框时拒绝覆盖新内容', () => {
        const controller = new AbortController();

        expect(canCommitInputBoxTranslation({
            signal: controller.signal,
            expectedValue: 'Hello',
            currentValue: 'Hello!',
            expectedConfigGeneration: 0,
            currentConfigGeneration: 0,
            isEnabled: true,
            isSiteDisabled: false,
        })).toBe(false);
        expect(canCommitInputBoxTranslation({
            signal: controller.signal,
            expectedValue: 'Hello',
            currentValue: 'Hello',
            expectedConfigGeneration: 0,
            currentConfigGeneration: 0,
            isEnabled: true,
            isSiteDisabled: false,
        })).toBe(true);
        expect(canCommitInputBoxTranslation({
            signal: controller.signal,
            expectedValue: 'Hello',
            currentValue: 'Hello',
            expectedConfigGeneration: 0,
            currentConfigGeneration: 0,
            expectedEditGeneration: 1,
            currentEditGeneration: 2,
            isEnabled: true,
            isSiteDisabled: false,
        })).toBe(false);
    });

    it('输入翻译关闭后快速恢复也会永久作废旧配置 generation', () => {
        const controller = new AbortController();

        expect(canCommitInputBoxTranslation({
            signal: controller.signal,
            expectedValue: 'Hello',
            currentValue: 'Hello',
            expectedConfigGeneration: 2,
            currentConfigGeneration: 3,
            // 模拟关闭后已经快速恢复，当前看起来又是 enabled。
            isEnabled: true,
            isSiteDisabled: false,
        })).toBe(false);
    });

    it('Gmail 与 Outlook 邮件编写框读取正文时止步于签名或引用回复边界，完整保护签名与历史会话', () => {
        expect(EMAIL_COMPOSE_BOUNDARY_SELECTOR).toContain('.gmail_signature');
        expect(EMAIL_COMPOSE_BOUNDARY_SELECTOR).toContain('#divRplyFwdMsg');

        const {document: gmailDoc} = parseHTML(
            '<div id="gmail" contenteditable="true"><p>Hello team,</p><p>Let us sync tomorrow.</p>'
            + '<span class="gmail_signature_prefix">-- </span><div class="gmail_signature">Alice</div>'
            + '<div class="gmail_quote">On Mon, Bob wrote: Old thread</div></div>',
        );
        const gmail = gmailDoc.getElementById('gmail') as unknown as HTMLElement;
        expect(findEmailComposeBoundary(gmail)?.className).toBe('gmail_signature_prefix');
        expect(getInputBoxText(gmail)).toBe('Hello team,\nLet us sync tomorrow.');

        // 嵌套容器内包含签名时，保留容器内位于签名之前的内容，裁掉签名及其后所有兄弟与引用
        const {document: outlookDoc} = parseHTML(
            '<div id="outlook" contenteditable="true"><div class="wrap"><span>Draft body</span>'
            + '<div id="Signature">Best regards, Bob</div><span>Trailing</span></div>'
            + '<div id="divRplyFwdMsg">From: Carol</div></div>',
        );
        const outlook = outlookDoc.getElementById('outlook') as unknown as HTMLElement;
        expect(findEmailComposeBoundary(outlook)?.id).toBe('Signature');
        expect(getInputBoxText(outlook)).toBe('Draft body');

        // 仅含签名、无正文的邮件编写框返回空串
        const {document: emptyMailDoc} = parseHTML(
            '<div id="empty-mail" contenteditable="true"><br><div data-testid="Signature">Sig only</div></div>',
        );
        expect(getInputBoxText(emptyMailDoc.getElementById('empty-mail') as unknown as HTMLElement)).toBe('');

        // 同时含邮件边界与 Slate 占位时同时剔除
        const {document: bothDoc} = parseHTML(
            '<div id="both" contenteditable="true"><p>Hi</p><span data-slate-placeholder="true">Hint</span><div class="gmail_extra">Quoted</div></div>',
        );
        expect(getInputBoxText(bothDoc.getElementById('both') as unknown as HTMLElement)).toBe('Hi');

        // 不含边界的普通编辑框返回 null
        expect(findEmailComposeBoundary(fakeElement('DIV', {contenteditable: 'true'}))).toBeNull();
    });

    it('三连触发上下文护栏拒绝空内容、行首空白缩进、行首分隔符与未闭合代码块围栏，放行正常正文', () => {
        // 空或纯空白原文
        expect(shouldAllowTripleTriggerContext('', '')).toBe(false);
        expect(shouldAllowTripleTriggerContext('   \n\t ', '   ')).toBe(false);

        // 行首缩进与 Markdown 分隔符（--- / === 在空行开头）
        expect(shouldAllowTripleTriggerContext('Hello\n', 'Hello\n')).toBe(false);
        expect(shouldAllowTripleTriggerContext('Hello\n  ', 'Hello\n  ')).toBe(false);
        expect(shouldAllowTripleTriggerContext('Hello\r\n\t', 'Hello\r\n\t')).toBe(false);
        expect(shouldAllowTripleTriggerContext('Hello', '')).toBe(false);
        expect(shouldAllowTripleTriggerContext('你好', '\u3000')).toBe(false);

        // 未闭合的 fenced code block（奇数个行首 ```）
        expect(shouldAllowTripleTriggerContext('```ts\nconst x = 1', '```ts\nconst x = 1')).toBe(false);
        expect(shouldAllowTripleTriggerContext('  ```js\nlet a = 1', '  ```js\nlet a = 1')).toBe(false);
        expect(shouldAllowTripleTriggerContext('```a\n1\n```\n```b\n2', '```a\n1\n```\n```b\n2')).toBe(false);

        // 已闭合代码块之后的正文、列首单行行内代码围栏（```code```）、行内反引号与普通文本均允许触发
        expect(shouldAllowTripleTriggerContext('```ts\nconst x = 1\n```\nTranslate me', '```ts\nconst x = 1\n```\nTranslate me')).toBe(true);
        expect(shouldAllowTripleTriggerContext('```code``` hello', '```code``` hello')).toBe(true);
        expect(shouldAllowTripleTriggerContext('inline ``` text', 'inline ``` text')).toBe(true);
        expect(shouldAllowTripleTriggerContext('Hello world', 'Hello world')).toBe(true);
    });

    it('断连克隆节点按块级与 <br> 序列化换行并过滤 style/script/隐藏节点，同时识别签名区内外光标位置', () => {
        // 即使真实浏览器中 disconnected clone 的 innerText 退化为 textContent，仍保留段落换行并过滤 style/script/hidden
        const {document: mailDoc} = parseHTML(
            '<div id="compose" contenteditable="true">'
            + '<style>.sig{color:gray}</style>'
            + '<div>Hi Alice,</div>'
            + '<div>Please review.</div>'
            + '<script>ignored()</script>'
            + '<span hidden>secret</span>'
            + '<span aria-hidden="true">icon</span>'
            + '<div style="display: none">invisible</div>'
            + '<div class="gmail_signature">-- Bob</div>'
            + '</div>',
        );
        const compose = mailDoc.getElementById('compose') as unknown as HTMLElement;
        const origClone = compose.cloneNode.bind(compose);
        compose.cloneNode = ((deep?: boolean) => {
            const cloned = origClone(deep) as HTMLElement;
            // 模拟真实浏览器断连克隆节点：innerText === textContent（不含块换行）
            Object.defineProperty(cloned, 'innerText', {get: () => cloned.textContent});
            return cloned;
        }) as typeof compose.cloneNode;
        expect(getInputBoxText(compose)).toBe('Hi Alice,\nPlease review.');

        // serializeEditableFragmentText 覆盖 <br>、空行、块后裸文本、注释节点与零宽字符
        const {document: fragDoc} = parseHTML(
            '<div id="frag"><div>Line 1</div><!-- comment --><div><br></div><div>\u200B</div><div>Line 2</div>tail<br>end</div>',
        );
        expect(serializeEditableFragmentText(fragDoc.getElementById('frag') as unknown as Node))
            .toBe('Line 1\n\nLine 2\ntail\nend');

        // 块后直接跟 <br> 与空文本节点
        const {document: brDoc} = parseHTML('<div id="b"><div>First</div><br>Second</div>');
        const brRoot = brDoc.getElementById('b') as unknown as HTMLElement;
        brRoot.insertBefore(brDoc.createTextNode(''), brRoot.firstChild);
        expect(serializeEditableFragmentText(brRoot as unknown as Node)).toBe('First\n\nSecond');

        // 光标位于签名/引用边界内部或其之后时被识别并拦截
        const {document: caretDoc} = parseHTML(
            '<div id="mail" contenteditable="true"><p>Body</p>'
            + '<div class="wrap"><div class="gmail_signature">-- Bob</div></div>'
            + '<p id="after">Quoted</p></div>',
        );
        const mail = caretDoc.getElementById('mail') as unknown as HTMLElement;
        const bodyText = mail.querySelector('p')!.firstChild as unknown as Node;
        const sigEl = mail.querySelector('.gmail_signature') as unknown as Node;
        const sigText = sigEl.firstChild as unknown as Node;
        const afterText = caretDoc.getElementById('after')!.firstChild as unknown as Node;

        expect(isCaretInOrAfterEmailBoundary(mail, bodyText, 4)).toBe(false);
        expect(isCaretInOrAfterEmailBoundary(mail, mail as unknown as Node, 1)).toBe(false);
        expect(isCaretInOrAfterEmailBoundary(mail, sigEl, 0)).toBe(true);
        expect(isCaretInOrAfterEmailBoundary(mail, sigText, 2)).toBe(true);
        expect(isCaretInOrAfterEmailBoundary(mail, afterText, 1)).toBe(true);
        expect(isCaretInOrAfterEmailBoundary(mail, mail as unknown as Node, 2)).toBe(true);
        expect(isCaretInOrAfterEmailBoundary(fakeElement('DIV', {contenteditable: 'true'}), bodyText, 0)).toBe(false);
    });
});
