/**
 * @file src/shared/dom/editingTarget.ts
 * 文件职责：判断页面事件是否发生在用户正在输入文字或编辑控件的场景，让网页快捷键与指针多击选词在输入框、可编辑区域和封闭组件里准确区分，同时不误拦播放器进度条、复选框、自定义展示元素或开放 ShadowRoot 自定义控件。
 * 主要内容：导出 isEditingInPage、isTypingKeystroke、isEditablePointerTarget 和 deepActiveElement；识别文本输入型表单控件、contenteditable 与 ARIA 输入角色，排除滑块/勾选等非文本 input 类型，逐层穿过开放 ShadowRoot 找到真实焦点，并为具有明确非输入角色的自定义元素放行快捷键，同时提供仅校验指针路径与选区范围的指针可编辑判定，避免无关旧 activeElement 或非编辑自定义元素宿主误拦划词。
 * 模块边界：本文件只读取事件路径与 document 焦点，不注册监听、不解析快捷键，也不阻止事件；是否响应按键由调用方的 feature 决定。
 */

const TYPING_ROLES = ['textbox', 'searchbox', 'combobox', 'spinbutton'];
const NON_TYPING_INPUT_TYPES = new Set([
    'button',
    'checkbox',
    'color',
    'file',
    'hidden',
    'image',
    'radio',
    'range',
    'reset',
    'submit',
]);
const NON_TYPING_CUSTOM_ROLES = new Set([
    'slider',
    'button',
    'switch',
    'menuitem',
    'menuitemradio',
    'menuitemcheckbox',
    'tab',
    'article',
    'link',
    'img',
    'heading',
]);
// 这些标签天生可聚焦；焦点停在它们上面不代表用户正在输入文字（文本型 INPUT 已由 isTypingTarget 先行拦下）。
const NATIVE_FOCUSABLE_TAGS = ['A', 'AREA', 'AUDIO', 'BUTTON', 'DETAILS', 'EMBED', 'IFRAME', 'INPUT', 'LABEL', 'OBJECT', 'SUMMARY', 'VIDEO'];

function isTypingTarget(target: EventTarget | null): boolean {
    const element = target as Element | null;
    if (!element || typeof (element as Element).getAttribute !== 'function') return false;
    if (element.tagName === 'INPUT') {
        const inputType = (element.getAttribute('type') ?? '').trim().toLowerCase();
        return !NON_TYPING_INPUT_TYPES.has(inputType);
    }
    if (['TEXTAREA', 'SELECT', 'OPTION'].includes(element.tagName)) return true;
    if ((element as HTMLElement).isContentEditable) return true;
    if (element.closest('[contenteditable="true"], [contenteditable="plaintext-only"], [contenteditable=""]')) return true;
    const role = element.getAttribute('role');
    return typeof role === 'string' && TYPING_ROLES.includes(role.toLowerCase());
}

export interface DeepActiveElementOptions {
    /** 最大 ShadowRoot 穿透深度；超出时返回 null。省略时仅受环路保护。 */
    readonly maxDepth?: number;
    /** 命中时立即终止并返回 null（例如排除扩展自身 UI）。 */
    readonly stopWhen?: (element: Element) => boolean;
}

/** 逐层穿过可读取的 ShadowRoot，找到真正持有焦点的元素，支持环路保护、深度限制与早停过滤。 */
export function deepActiveElement(pageDocument: Document, options?: DeepActiveElementOptions): Element | null {
    let active: Element | null = pageDocument.activeElement;
    const visited = new Set<Element>();
    const maxDepth = options?.maxDepth ?? Infinity;
    const stopWhen = options?.stopWhen;
    for (let depth = 0; active && depth < maxDepth; depth++) {
        if (stopWhen?.(active)) return null;
        visited.add(active);
        const next = active.shadowRoot?.activeElement;
        if (!next || visited.has(next)) return active;
        active = next;
    }
    return null;
}

/** 焦点停在无法读取的封闭 ShadowRoot 宿主或无明确非输入角色的自定义元素上时，保守当作输入场景放行按键。 */
function isOpaqueFocusHost(element: Element): boolean {
    if (['BODY', 'HTML'].includes(element.tagName)) return false;
    if (element.shadowRoot) return false;
    if (element.tagName.includes('-')) {
        const role = element.getAttribute('role');
        return !(typeof role === 'string' && NON_TYPING_CUSTOM_ROLES.has(role.trim().toLowerCase()));
    }
    if (element.hasAttribute('tabindex')) return false;
    return !NATIVE_FOCUSABLE_TAGS.includes(element.tagName);
}

/** 判断事件是否发生在输入场景：事件路径或当前焦点落在可输入元素上时返回 true。 */
export function isEditingInPage(event: Event, pageDocument: Document = document): boolean {
    if (typeof event.composedPath === 'function' && event.composedPath().some(isTypingTarget)) return true;
    const focused = deepActiveElement(pageDocument);
    return Boolean(focused) && (isTypingTarget(focused) || isOpaqueFocusHost(focused!));
}

/**
 * 判断按键是否是用户正在输入的字符：输入法组合期间，或在输入场景内按下不含 Control/Alt/Meta 的组合
 * （如 Shift+1、F9、数字）。macOS Safari 在中文输入法或 Option 死键下会为修饰键组合设置 keyCode=229，
 * 仅在未按下 Control/Alt/Meta 时把非组合态的 229 当作输入法按键，避免误吞页面级快捷键。
 */
export function isTypingKeystroke(event: KeyboardEvent, pageDocument: Document = document): boolean {
    if (event.isComposing) return true;
    if (event.ctrlKey || event.altKey || event.metaKey) return false;
    return event.keyCode === 229 || isEditingInPage(event, pageDocument);
}

const EDITABLE_POINTER_SELECTOR =
    'input:not([type="button"]):not([type="checkbox"]):not([type="color"]):not([type="file"]):not([type="hidden"]):not([type="image"]):not([type="radio"]):not([type="range"]):not([type="reset"]):not([type="submit"]), textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"], [role="spinbutton"]';

function isEditableSelectionTarget(target: EventTarget | null): boolean {
    if (!target || typeof target !== 'object') return false;
    const element = ('tagName' in target || 'isContentEditable' in target || 'closest' in target)
        ? target as Element
        : ('parentElement' in target ? (target as Node).parentElement : null);
    if (!element) return false;
    return Boolean((element as HTMLElement).isContentEditable)
        || isTypingTarget(element)
        || Boolean(typeof element.closest === 'function' && element.closest(EDITABLE_POINTER_SELECTOR));
}

function readSelectionRange(selection: Pick<Selection, 'rangeCount' | 'getRangeAt'> | Range | null | undefined): Range | null {
    if (!selection) return null;
    if ('startContainer' in selection) return selection;
    if (selection.rangeCount <= 0) return null;
    try {
        return selection.getRangeAt(0);
    } catch {
        return null;
    }
}

/** 判定指针选词是否命中可编辑目标或可编辑选区，不因无关的旧 activeElement 或非编辑自定义元素宿主误判。 */
export function isEditablePointerTarget(
    event: Event,
    selection?: Pick<Selection, 'rangeCount' | 'getRangeAt'> | Range | null,
): boolean {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    if (path.some(isEditableSelectionTarget)) return true;
    const range = readSelectionRange(selection);
    if (!range) return false;
    return isEditableSelectionTarget(range.commonAncestorContainer)
        || isEditableSelectionTarget(range.startContainer)
        || isEditableSelectionTarget(range.endContainer);
}
