/**
 * @file tests/writingPrecheckUi.test.ts
 * 文件职责：在真实 Vue SFC 渲染下验证本地写作预检就地修正浮卡（WritingPrecheckCard.vue）的全部交互、键盘无障碍与零硬编码色值约束。
 * 主要内容：使用 linkedom 与 vue.createRenderer 挂载 WritingPrecheckCard.vue，测试一键采纳、多建议采纳、忽略此次、忽略此词、AI 深度润色整句、多问题翻页、Escape/Enter/方向键键盘操作、无建议兜底展示、视口安全定位及样式表零硬编码十六进制色值门禁。
 * 模块边界：仅验证预检卡片组件行为与样式合规，不发起网络请求或真实浏览器实例。
 */

import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import * as vue from 'vue';
import type {WritingPrecheckIssue} from '@/src/core/writing-precheck';
import type {PrecheckRect, PrecheckViewport} from '@/src/features/writing-assistant/precheck/controller';
import WritingPrecheckCard from '@/src/features/writing-assistant/ui/WritingPrecheckCard.vue';

vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        t: (key: string, params?: Record<string, unknown>) =>
            params ? `${key}:${JSON.stringify(params)}` : key,
    }),
}));

const SAMPLE_ISSUES: WritingPrecheckIssue[] = [
    {
        id: 'spelling:0:3:teh',
        start: 0,
        end: 3,
        matchedText: 'teh',
        category: 'spelling',
        severity: 'error',
        ruleId: 'spelling-common-typo',
        message: '拼写可能有误：“teh” 建议改为 “the”',
        suggestions: [
            {replacement: 'the', label: 'the'},
            {replacement: 'The', label: 'The'},
        ],
    },
    {
        id: 'spacing:10:14:用TS',
        start: 10,
        end: 14,
        matchedText: '用TS',
        category: 'spacing',
        severity: 'style',
        ruleId: 'spacing-cjk-latin',
        message: '中英文之间建议留一格半角空格',
        suggestions: [],
    },
];

let cleanupApp: (() => void) | undefined;

afterEach(() => {
    cleanupApp?.();
    cleanupApp = undefined;
    vi.unstubAllGlobals();
});

function mountPrecheckCard(initial: {
    visible: boolean;
    issues: readonly WritingPrecheckIssue[];
    activeIndex?: number;
    anchorRect?: PrecheckRect | null;
    viewport?: PrecheckViewport | null;
    dark?: boolean;
}) {
    const dom = parseHTML('<!doctype html><html><body><div id="mount"></div></body></html>');
    const doc = dom.document;
    const handlers = new Map<Element, Record<string, (...args: unknown[]) => void>>();

    const renderer = vue.createRenderer({
        patchProp(el: any, key: string, _prev: unknown, value: any) {
            const map = handlers.get(el) ?? {};
            handlers.set(el, map);
            if (/^on[A-Z]/u.test(key)) {
                map[key] = value;
                return;
            }
            if (key === 'style' && value && typeof value === 'object') {
                el.setAttribute('style', Object.entries(value).map(([k, v]) => `${k}:${v}`).join(';'));
                return;
            }
            if (value === false || value === undefined || value === null) el.removeAttribute(key);
            else el.setAttribute(key, String(value));
        },
        insert: (child: any, parent: any, anchor: any = null) => parent.insertBefore(child, anchor),
        remove: (node: any) => node.parentNode?.removeChild(node),
        createElement: tag => doc.createElement(tag),
        createText: value => doc.createTextNode(value),
        createComment: value => doc.createComment(value),
        setText: (node: any, value) => { node.nodeValue = value; },
        setElementText: (el: any, value) => { el.textContent = value; },
        parentNode: (node: any) => node.parentNode,
        nextSibling: (node: any) => node.nextSibling,
        querySelector: selector => doc.querySelector(selector),
        setScopeId: () => {},
        cloneNode: (node: any) => node.cloneNode(true),
        insertStaticContent: (html: string, parent: any, anchor: any) => {
            const template = doc.createElement('template');
            template.innerHTML = html;
            const first = template.content.firstChild!;
            const last = template.content.lastChild!;
            parent.insertBefore(template.content, anchor);
            return [first, last];
        },
    });

    const events = {
        accept: vi.fn(),
        ignoreOnce: vi.fn(),
        ignoreWord: vi.fn(),
        aiPolish: vi.fn(),
        navigate: vi.fn(),
        close: vi.fn(),
    };
    const state = vue.reactive({
        visible: initial.visible,
        issues: initial.issues,
        activeIndex: initial.activeIndex ?? 0,
        anchorRect: initial.anchorRect !== undefined
            ? initial.anchorRect
            : {left: 80, top: 100, right: 140, bottom: 120, width: 60, height: 20},
        viewport: initial.viewport !== undefined
            ? initial.viewport
            : {offsetLeft: 0, offsetTop: 0, width: 1200, height: 800},
        elapsedMs: 1.4,
        dark: initial.dark ?? false,
    });

    const app = renderer.createApp({
        setup: () => () => vue.h(WritingPrecheckCard, {
            ...state,
            onAccept: events.accept,
            onIgnoreOnce: events.ignoreOnce,
            onIgnoreWord: events.ignoreWord,
            onAiPolish: events.aiPolish,
            onNavigate: events.navigate,
            onClose: events.close,
        }),
    });
    const container = doc.getElementById('mount')!;
    app.mount(container);
    cleanupApp = () => app.unmount();

    const trigger = (testId: string, eventName: string, payload?: unknown) => {
        const el = container.querySelector(`[data-testid="${testId}"]`);
        expect(el, testId).not.toBeNull();
        handlers.get(el!)?.[eventName]?.(payload);
    };

    return {container, state, events, trigger};
}

describe('WritingPrecheckCard Vue behavior and token discipline', () => {
    it('renders issue details, emits accept/ignore/aiPolish/navigate/close and supports keyboard shortcuts', async () => {
        const {container, state, events, trigger} = mountPrecheckCard({
            visible: true,
            issues: SAMPLE_ISSUES,
            activeIndex: 0,
            dark: true,
        });
        await vue.nextTick();

        const card = container.querySelector('[data-testid="writing-precheck-card"]') as HTMLElement;
        expect(card).not.toBeNull();
        expect(card.getAttribute('data-theme')).toBe('dark');
        expect(card.getAttribute('data-severity')).toBe('error');
        expect(container.querySelector('[data-testid="precheck-counter"]')?.textContent).toContain('"current":1,"total":2');

        trigger('precheck-accept-primary', 'onClick');
        expect(events.accept).toHaveBeenCalledWith(SAMPLE_ISSUES[0], 'the');
        trigger('precheck-accept-1', 'onClick');
        expect(events.accept).toHaveBeenCalledWith(SAMPLE_ISSUES[0], 'The');

        trigger('precheck-ignore-once', 'onClick');
        expect(events.ignoreOnce).toHaveBeenCalledWith(SAMPLE_ISSUES[0]);

        trigger('precheck-ignore-word', 'onClick');
        expect(events.ignoreWord).toHaveBeenCalledWith('teh');

        trigger('precheck-ai-polish', 'onClick');
        expect(events.aiPolish).toHaveBeenCalledWith(SAMPLE_ISSUES[0]);

        trigger('precheck-next', 'onClick');
        expect(events.navigate).toHaveBeenCalledWith(1);

        // Linear SVG icons on navigation, close, and AI polish buttons
        expect(container.querySelector('[data-testid="precheck-prev"] svg')).not.toBeNull();
        expect(container.querySelector('[data-testid="precheck-next"] svg')).not.toBeNull();
        expect(container.querySelector('[data-testid="precheck-close"] svg')).not.toBeNull();
        expect(container.querySelector('[data-testid="precheck-ai-polish"] svg')).not.toBeNull();

        // Keyboard shortcuts on card (ArrowLeft/Right, Alt+ArrowUp/Down, Enter, Escape)
        const keyEvent = (key: string, target: unknown = card, currentTarget: unknown = card, altKey = false) => ({
            key,
            altKey,
            target,
            currentTarget,
            preventDefault: vi.fn(),
        });
        trigger('writing-precheck-card', 'onKeydown', keyEvent('ArrowRight'));
        expect(events.navigate).toHaveBeenLastCalledWith(1);
        trigger('writing-precheck-card', 'onKeydown', keyEvent('ArrowDown', card, card, true));
        expect(events.navigate).toHaveBeenLastCalledWith(1);
        trigger('writing-precheck-card', 'onKeydown', keyEvent('ArrowDown', card, card, false));
        trigger('writing-precheck-card', 'onKeydown', keyEvent('Enter'));
        expect(events.accept).toHaveBeenCalledTimes(3);
        trigger('writing-precheck-card', 'onKeydown', keyEvent('Enter', {}, card)); // child target ignored
        expect(events.accept).toHaveBeenCalledTimes(3);
        trigger('writing-precheck-card', 'onKeydown', keyEvent('Escape'));
        expect(events.close).toHaveBeenCalledTimes(1);
        trigger('writing-precheck-card', 'onKeydown', keyEvent('Tab')); // unhandled key ignored

        // Switch to second issue (no suggestions) + light theme + fallback viewport (with & without window) + single-issue view
        state.activeIndex = 1;
        state.dark = false;
        state.viewport = null;
        await vue.nextTick();
        vi.stubGlobal('window', {innerWidth: 1024, innerHeight: 768});
        state.anchorRect = {left: 50, top: 60, right: 110, bottom: 80, width: 60, height: 20};
        await vue.nextTick();
        vi.unstubAllGlobals();
        expect(container.querySelector('[data-testid="precheck-no-suggestions"]')).not.toBeNull();
        trigger('writing-precheck-card', 'onKeydown', keyEvent('ArrowLeft'));
        expect(events.navigate).toHaveBeenLastCalledWith(0);
        trigger('writing-precheck-card', 'onKeydown', keyEvent('ArrowUp', card, card, true));
        expect(events.navigate).toHaveBeenLastCalledWith(0);
        trigger('writing-precheck-card', 'onKeydown', keyEvent('ArrowUp', card, card, false));
        trigger('precheck-prev', 'onClick');
        expect(events.navigate).toHaveBeenLastCalledWith(0);
        trigger('precheck-close', 'onClick');
        expect(events.close).toHaveBeenCalledTimes(2);

        state.issues = [SAMPLE_ISSUES[0]!];
        state.activeIndex = 0;
        await vue.nextTick();
        expect(container.querySelector('[data-testid="precheck-counter"]')).toBeNull();

        state.anchorRect = null;
        await vue.nextTick();
        state.issues = [];
        await vue.nextTick();
        expect(container.querySelector('[data-testid="writing-precheck-card"]')).toBeNull();

        state.issues = SAMPLE_ISSUES;
        state.visible = false;
        await vue.nextTick();
        expect(container.querySelector('[data-testid="writing-precheck-card"]')).toBeNull();
    });

    it('contains zero hardcoded hex colors in component style block', () => {
        const source = readFileSync(
            resolve(__dirname, '../src/features/writing-assistant/ui/WritingPrecheckCard.vue'),
            'utf8',
        );
        const styleBlock = source.match(/<style\b[^>]*>([\s\S]*?)<\/style>/u)?.[1] ?? '';
        expect(styleBlock).toContain('shadow-tokens.css');
        expect(styleBlock).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
    });
});
