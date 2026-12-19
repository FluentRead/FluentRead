/**
 * @file src/features/site-rules/content/ruleElementPicker.ts
 * 文件职责：提供页面内可视化规则元素拾取器，让用户直接点选页面元素并选择「纳入翻译」或「排除翻译」，生成可并入网站规则的 `+`/`-` 选择器补丁。
 * 主要内容：在封闭 Shadow Root 中渲染跟随指针的高亮框、提示条和操作面板；用 elementsFromPoint 按层叠顺序命中元素并跳过 FluentRead 自身界面、译文节点、不可见与全透明元素（遍历上限 500）；拾取后生成稳定选择器并显示页面命中数；Escape、右键、取消按钮或页面卸载都会移除全部监听、DOM 与样式。
 * 模块边界：只负责选择交互与补丁结构，不读写站点适配设置或存储（由 onPick 回调的调用方并入规则）；选择器生成归 stableSelector.ts，补丁合并与编译归 core/site-adaptation；全部样式使用 shadow-tokens.css 的 --fr-* 令牌。
 */

import type {SiteSelectorPatch} from '@/src/core/site-adaptation/customPatchRule';
import shadowTokensCss from '@/src/ui/styles/shadow-tokens.css?inline';
import pickerCss from './ruleElementPicker.css?inline';
import {countSelectorMatches, generateStableSelector} from './stableSelector';

export type RuleElementPickAction = 'include' | 'exclude';

export interface RuleElementPickResult {
    readonly action: RuleElementPickAction;
    readonly selector: string;
    /** 选择器在页面上的命中数，用于提示补丁影响范围。 */
    readonly matchCount: number;
    readonly patch: SiteSelectorPatch;
}

export interface RuleElementPickerLabels {
    readonly hint: string;
    readonly include: string;
    readonly exclude: string;
    readonly cancel: string;
    readonly matched: (count: number) => string;
}

export interface RuleElementPickerOptions {
    onPick(result: RuleElementPickResult): void;
    onCancel?(): void;
    labels?: Partial<RuleElementPickerLabels>;
}

export interface RuleElementPickerHandle {
    dispose(): void;
}

export const RULE_ELEMENT_PICKER_HOST_ATTRIBUTE = 'rule-element-picker';
/** 单次命中测试最多检查的层叠元素数量，防止恶意页面构造超深层叠拖慢指针事件。 */
export const RULE_ELEMENT_PICKER_MAX_VISITED = 500;

const DEFAULT_LABELS: RuleElementPickerLabels = {
    hint: '点击选择页面元素 · Esc 取消',
    include: '+ 纳入翻译',
    exclude: '- 排除翻译',
    cancel: '取消',
    matched: (count) => `页面命中 ${count} 处`,
};
const OWN_UI_SELECTOR = '[data-fluent-read-ui], [data-fr-translation-owned="true"], [data-fr-translation-segment="true"]';
const BOX_OUTSET = 2;
const PANEL_GAP = 8;
const VIEWPORT_MARGIN = 8;
const BLOCKED_POINTER_EVENTS = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'auxclick'] as const;
const HOST_STYLES: Readonly<Record<string, string>> = {
    display: 'block', position: 'fixed', top: '0', left: '0', width: '0', height: '0', margin: '0', padding: '0',
    border: '0', overflow: 'visible', opacity: '1', visibility: 'visible', transform: 'none', 'pointer-events': 'none',
    'z-index': '2147483647',
};

let activeHandle: RuleElementPickerHandle | null = null;

export function isRuleElementPickerActive(): boolean {
    return activeHandle !== null;
}

/** 纳入翻译：加入正文目标并撤销可能存在的排除；排除翻译：加入排除并撤销正文目标。 */
export function buildPickSelectorPatch(action: RuleElementPickAction, selector: string): SiteSelectorPatch {
    return action === 'include'
        ? {content: [`+ ${selector}`], exclude: [`- ${selector}`]}
        : {exclude: [`+ ${selector}`], content: [`- ${selector}`]};
}

function isPickable(element: Element): boolean {
    if (element === document.documentElement || element === document.body || element.closest(OWN_UI_SELECTOR)) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = document.defaultView!.getComputedStyle(element);
    return style.visibility !== 'hidden' && style.visibility !== 'collapse' && Number.parseFloat(style.opacity) !== 0;
}

/** 按层叠顺序（最上层优先）返回指针处第一个可见的网页元素，跳过自身界面与全透明遮罩。 */
function pickableElementAt(x: number, y: number): Element | null {
    let visited = 0;
    for (const element of document.elementsFromPoint(x, y)) {
        visited += 1;
        if (visited > RULE_ELEMENT_PICKER_MAX_VISITED) return null;
        if (isPickable(element)) return element;
    }
    return null;
}

function createElement<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
    const element = document.createElement(tag);
    element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
}

/**
 * 进入拾取模式；已在拾取中时返回现有句柄且不替换回调。
 * 选择后由 onPick 接收补丁，取消（Escape、右键、取消按钮）触发 onCancel；两种结束都会彻底清理。
 */
export function startRuleElementPicker(options: RuleElementPickerOptions): RuleElementPickerHandle {
    if (activeHandle) return activeHandle;
    const labels: RuleElementPickerLabels = {...DEFAULT_LABELS, ...options.labels};
    const controller = new AbortController();
    const {signal} = controller;

    const host = document.createElement('fluent-read-rule-picker');
    host.setAttribute('data-fluent-read-ui', RULE_ELEMENT_PICKER_HOST_ATTRIBUTE);
    host.setAttribute('translate', 'no');
    for (const [property, value] of Object.entries(HOST_STYLES)) host.style.setProperty(property, value, 'important');
    const shadow = host.attachShadow({mode: 'closed'});
    const style = document.createElement('style');
    style.textContent = `${shadowTokensCss}\n${pickerCss}`;
    const box = createElement('div', 'fr-rule-picker-box');
    const hint = createElement('div', 'fr-rule-picker-hint is-visible', labels.hint);
    hint.setAttribute('role', 'status');
    const panel = createElement('div', 'fr-rule-picker-panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', `${labels.include} / ${labels.exclude}`);
    const selectorText = createElement('code', 'fr-rule-picker-selector');
    const count = createElement('div', 'fr-rule-picker-count');
    count.setAttribute('role', 'status');
    count.setAttribute('aria-live', 'polite');
    const actions = createElement('div', 'fr-rule-picker-actions');
    const button = (className: string, text: string): HTMLButtonElement => {
        const element = createElement('button', `fr-rule-picker-button ${className}`, text);
        element.type = 'button';
        return element;
    };
    const includeButton = button('is-primary', labels.include);
    const excludeButton = button('', labels.exclude);
    const cancelButton = button('', labels.cancel);
    actions.append(includeButton, excludeButton, cancelButton);
    panel.append(selectorText, count, actions);
    shadow.append(style, box, hint, panel);

    let hovered: Element | null = null;
    let selected: Element | null = null;
    let selector = '';
    let matchCount = 0;
    let disposed = false;

    const placePanel = (rect: DOMRect): void => {
        const width = panel.offsetWidth;
        const height = panel.offsetHeight;
        const below = rect.bottom + PANEL_GAP;
        const top = below + height + VIEWPORT_MARGIN <= window.innerHeight ? below : Math.max(VIEWPORT_MARGIN, rect.top - PANEL_GAP - height);
        const left = Math.min(Math.max(rect.left, VIEWPORT_MARGIN), Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN));
        panel.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    };

    const render = (): void => {
        if (selected && !selected.isConnected) selected = null;
        const target = selected ?? (hovered?.isConnected ? hovered : null);
        box.classList.toggle('is-visible', target !== null);
        box.classList.toggle('is-selected', selected !== null);
        hint.classList.toggle('is-visible', selected === null);
        panel.classList.toggle('is-visible', selected !== null);
        if (!target) return;
        const rect = target.getBoundingClientRect();
        box.style.transform = `translate(${Math.round(rect.left - BOX_OUTSET)}px, ${Math.round(rect.top - BOX_OUTSET)}px)`;
        box.style.width = `${Math.round(rect.width + BOX_OUTSET * 2)}px`;
        box.style.height = `${Math.round(rect.height + BOX_OUTSET * 2)}px`;
        if (selected) placePanel(rect);
    };

    const select = (element: Element): void => {
        selected = element;
        selector = generateStableSelector(element);
        matchCount = countSelectorMatches(selector);
        selectorText.textContent = selector;
        count.textContent = labels.matched(matchCount);
        render();
        includeButton.focus({preventScroll: true});
    };

    const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        controller.abort();
        host.remove();
        activeHandle = null;
    };
    const cancel = (): void => {
        dispose();
        options.onCancel?.();
    };
    const finish = (action: RuleElementPickAction): void => {
        const result: RuleElementPickResult = {action, selector, matchCount, patch: buildPickSelectorPatch(action, selector)};
        dispose();
        options.onPick(result);
    };

    const listen = <K extends keyof WindowEventMap>(
        type: K,
        listener: (event: WindowEventMap[K]) => void,
        passive = false,
    ): void => window.addEventListener(type, listener, {capture: true, passive, signal});
    const fromOwnUi = (event: Event): boolean => event.composedPath().includes(host);
    const block = (event: Event): void => {
        event.preventDefault();
        event.stopImmediatePropagation();
    };

    listen('pointermove', (event) => {
        if (selected || fromOwnUi(event)) return;
        const next = pickableElementAt(event.clientX, event.clientY);
        if (next === hovered) return;
        hovered = next;
        render();
    }, true);
    for (const type of BLOCKED_POINTER_EVENTS) {
        listen(type, (event) => { if (!fromOwnUi(event)) block(event); });
    }
    listen('click', (event) => {
        if (fromOwnUi(event)) return;
        block(event);
        const element = pickableElementAt(event.clientX, event.clientY);
        if (element) select(element);
    });
    listen('contextmenu', (event) => {
        block(event);
        cancel();
    });
    listen('keydown', (event) => {
        if (event.key !== 'Escape') return;
        block(event);
        cancel();
    });
    listen('scroll', render, true);
    listen('resize', render, true);
    listen('pagehide', dispose, true);
    includeButton.addEventListener('click', () => finish('include'), {signal});
    excludeButton.addEventListener('click', () => finish('exclude'), {signal});
    cancelButton.addEventListener('click', cancel, {signal});

    document.documentElement.appendChild(host);
    activeHandle = {dispose};
    return activeHandle;
}
