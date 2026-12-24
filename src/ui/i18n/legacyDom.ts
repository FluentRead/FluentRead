/**
 * @file src/ui/i18n/legacyDom.ts
 *
 * 文件职责：隔离尚未 key 化的扩展 UI 文案迁移与 DOM 所有权规则。
 * 主要内容：提供自有 UI 根节点扫描、v-ui-i18n 指令及 document 扫描的统一生命周期；保留旧文案来源以支持语言往返，
 * 保护用户内容、代码与富文本编辑文本，并在卸载或初始化失败时释放 watcher、observer 和延迟任务。
 * 模块边界：只适配调用方明确授权的 UI 子树，不写入语言配置、不加载资源、不修改 document 标题或语言；
 * 语言响应式上下文由 src/ui/i18n.ts 提供，本模块通过独立 types.ts 引用契约，避免反向依赖运行入口。
 */

import {watch, type Directive} from 'vue';
import {DEFAULT_UI_LANGUAGE, type UiLanguage} from '@/src/core/i18n/language';
import type {UiI18nContext} from './types';

interface TrackedText {
    source: string;
    lastRendered: string;
    version: string;
    translator: UiI18nContext['translateLegacy'];
}

interface TrackedAttribute {
    source: string;
    lastRendered: string;
    version: string;
    translator: UiI18nContext['translateLegacy'];
}

interface UiI18nDirectiveState {
    lastScanLanguage?: UiLanguage;
    observer: MutationObserver;
    context: UiI18nContext;
    refreshQueued: boolean;
    refreshTimer?: ReturnType<typeof setTimeout>;
    refreshing: boolean;
    disposed: boolean;
    refreshAgain: boolean;
    pendingFullScan: boolean;
    pendingNodes: Set<Node>;
    text: WeakMap<Text, TrackedText>;
    attributes: WeakMap<HTMLElement, Map<string, TrackedAttribute>>;
    stopLanguageWatch: () => void;
    refresh: () => void;
}

const TRANSLATABLE_ATTRIBUTES = ['aria-label', 'aria-description', 'placeholder', 'title', 'alt'] as const;
const NON_UI_TEXT_SELECTOR = '[data-i18n-ignore], code, pre, script, style, textarea';
const NON_UI_ELEMENT_TAGS = new Set(['SCRIPT', 'STYLE']);
const NON_UI_TEXT_TAGS = new Set(['CODE', 'PRE', 'SCRIPT', 'STYLE', 'TEXTAREA']);

function isContentEditableActive(element: Element): boolean {
    const editable = element.getAttribute('contenteditable');
    if (editable === null) return false;
    const normalized = editable.toLowerCase();
    return normalized === '' || normalized === 'true' || normalized === 'plaintext-only';
}

function isIgnoredElement(element: Element): boolean {
    return Boolean(element.closest('[data-i18n-ignore]')) || NON_UI_ELEMENT_TAGS.has(element.tagName);
}

function isIgnoredTextElement(element: Element | null): boolean {
    // 跟读等正文组件会嵌套 span；内容祖先的排除规则必须继续保护这些后代文本。
    if (!element || element.closest(NON_UI_TEXT_SELECTOR)) return true;
    // 编辑区域内不可编辑的 mention 等片段也属于用户内容；独立 false 根仍可承载自有 UI。
    let editingHost = element.closest('[contenteditable]');
    while (editingHost) {
        if (isContentEditableActive(editingHost)) return true;
        // false 和无效枚举值均不能解除祖先编辑区域的内容所有权。
        editingHost = editingHost.parentElement?.closest('[contenteditable]') ?? null;
    }
    return false;
}

const UI_MUTATION_OBSERVER_OPTIONS: MutationObserverInit = {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: [...TRANSLATABLE_ATTRIBUTES],
};

function collectDirtyMutationNodes(records: readonly MutationRecord[], targetSet: Set<Node>): boolean {
    let addedAny = false;
    for (let i = 0; i < records.length; i += 1) {
        const record = records[i]!;
        if (record.type === 'attributes') {
            const element = record.target as Element;
            if (!isIgnoredElement(element)) {
                targetSet.add(element);
                addedAny = true;
            }
            continue;
        }
        if (record.type === 'characterData') {
            const textNode = record.target as Text;
            if (!isIgnoredTextElement(textNode.parentElement)) {
                targetSet.add(textNode);
                addedAny = true;
            }
            continue;
        }
        // 观察范围固定为 HTMLElement 子树，childList 的目标只会是其中的元素。
        if (isIgnoredElement(record.target as Element)) continue;
        const addedNodes = record.addedNodes;
        for (let j = 0; j < addedNodes.length; j += 1) {
            const node = addedNodes[j]!;
            if (node.nodeType !== Node.ELEMENT_NODE || !isIgnoredElement(node as Element)) {
                targetSet.add(node);
                addedAny = true;
            }
        }
    }
    return addedAny;
}

function observeUiRoot(root: HTMLElement, observer: MutationObserver): void {
    observer.observe(root, UI_MUTATION_OBSERVER_OPTIONS);
}

function flushUiScan(root: HTMLElement, state: UiI18nDirectiveState): void {
    const language = state.context.language.value;
    const needsFullScan = state.pendingFullScan || state.lastScanLanguage !== language;
    const dirtyNodes = needsFullScan ? null : Array.from(state.pendingNodes);
    state.pendingFullScan = false;
    state.pendingNodes.clear();
    if (needsFullScan) {
        scanUiRoot(root, state.context, state);
        return;
    }
    scanDirtyNodes(root, dirtyNodes!, state.context, state);
}

function scheduleUiRefresh(root: HTMLElement, state: UiI18nDirectiveState, fullScan: boolean): void {
    if (state.disposed) return;
    if (fullScan) state.pendingFullScan = true;
    if (state.refreshing) {
        state.refreshAgain = true;
        return;
    }
    if (state.refreshQueued) return;
    state.refreshQueued = true;
    state.refreshTimer = setTimeout(() => {
        state.refreshTimer = undefined;
        state.refreshQueued = false;
        if (state.disposed || !root.isConnected) return;
        state.refreshing = true;
        state.observer.disconnect();
        try {
            flushUiScan(root, state);
        } finally {
            state.refreshing = false;
            if (!state.disposed && root.isConnected) observeUiRoot(root, state.observer);
            if (!state.disposed && state.refreshAgain) {
                state.refreshAgain = false;
                scheduleUiRefresh(root, state, state.pendingFullScan);
            }
        }
    }, 0);
}

function createNodeTranslators(context: UiI18nContext, state: UiI18nDirectiveState) {
    const language = context.language.value;
    const version = `${language}:${context.bundleRevision.value}`;
    const translator = context.translateLegacy;

    const translateTextNode = (textNode: Text): void => {
        const current = textNode.data;
        if (!current.trim()) return;
        const tracked = state.text.get(textNode);
        const sameRendered = Boolean(tracked && current === tracked.lastRendered);
        if (!sameRendered || tracked!.version !== version || tracked!.translator !== translator) {
            const source = sameRendered ? tracked!.source : current;
            const translated = translator(source);
            if (translated !== current) textNode.data = translated;
            state.text.set(textNode, {source, lastRendered: translated, version, translator});
        }
    };

    const translateElementAttributes = (element: HTMLElement): void => {
        let trackedAttributes: Map<string, TrackedAttribute> | undefined;
        for (let i = 0; i < TRANSLATABLE_ATTRIBUTES.length; i += 1) {
            const attribute = TRANSLATABLE_ATTRIBUTES[i]!;
            const current = element.getAttribute(attribute);
            if (!current?.trim()) continue;
            trackedAttributes ??= state.attributes.get(element);
            if (!trackedAttributes) {
                trackedAttributes = new Map();
                state.attributes.set(element, trackedAttributes);
            }
            const tracked = trackedAttributes.get(attribute);
            const sameRendered = Boolean(tracked && current === tracked.lastRendered);
            if (sameRendered && tracked!.version === version && tracked!.translator === translator) continue;
            const source = sameRendered ? tracked!.source : current;
            const translated = translator(source);
            if (translated !== current) element.setAttribute(attribute, translated);
            trackedAttributes.set(attribute, {source, lastRendered: translated, version, translator});
        }
    };

    const scanElementSubtree = (rootElement: HTMLElement, rootTextIgnored: boolean): void => {
        translateElementAttributes(rootElement);
        const stack: Array<{node: Node; textIgnored: boolean}> = [];
        for (let child = rootElement.lastChild; child; child = child.previousSibling) {
            stack.push({node: child, textIgnored: rootTextIgnored});
        }
        while (stack.length > 0) {
            const {node, textIgnored} = stack.pop()!;
            if (node.nodeType === Node.TEXT_NODE) {
                if (!textIgnored) translateTextNode(node as Text);
                continue;
            }
            if (node.nodeType !== Node.ELEMENT_NODE) continue;
            const element = node as HTMLElement;
            if (NON_UI_ELEMENT_TAGS.has(element.tagName) || element.hasAttribute('data-i18n-ignore')) continue;
            translateElementAttributes(element);
            const childTextIgnored = textIgnored
                || NON_UI_TEXT_TAGS.has(element.tagName)
                || isContentEditableActive(element);
            for (let child = element.lastChild; child; child = child.previousSibling) {
                stack.push({node: child, textIgnored: childTextIgnored});
            }
        }
    };

    return {translateTextNode, scanElementSubtree};
}

function scanDirtyNodes(
    root: HTMLElement,
    dirtyNodes: readonly Node[],
    context: UiI18nContext,
    state: UiI18nDirectiveState,
): void {
    if (isIgnoredElement(root)) return;
    const {translateTextNode, scanElementSubtree} = createNodeTranslators(context, state);
    for (let i = 0; i < dirtyNodes.length; i += 1) {
        const node = dirtyNodes[i]!;
        if (node.nodeType === Node.TEXT_NODE) {
            const textNode = node as Text;
            if (!isIgnoredTextElement(textNode.parentElement)) translateTextNode(textNode);
            continue;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const element = node as HTMLElement;
        if (!element.isConnected || isIgnoredElement(element)) continue;
        scanElementSubtree(element, isIgnoredTextElement(element));
    }
}

function scanUiRoot(root: HTMLElement, context: UiI18nContext, state: UiI18nDirectiveState): void {
    if (isIgnoredElement(root)) return;
    // 模板的旧文案本身就是简体中文；冷启动与普通中文交互无需遍历整个 DOM。
    // 非中文切回中文必须扫描一次，恢复之前由此 observer 翻译的文本和属性。
    const language = context.language.value;
    if (language === DEFAULT_UI_LANGUAGE
        && (!state.lastScanLanguage || state.lastScanLanguage === DEFAULT_UI_LANGUAGE)) return;
    state.lastScanLanguage = language;
    const {scanElementSubtree} = createNodeTranslators(context, state);
    // 单次自顶向下显式栈遍历：整棵 data-i18n-ignore/script/style 子树 O(1) 剪枝，
    // 消除 TreeWalker + querySelectorAll 以及对每个文本节点重复执行祖先 closest() 的开销。
    scanElementSubtree(root, isIgnoredTextElement(root));
}

const observedRootsByContext = new WeakMap<HTMLElement, WeakSet<UiI18nContext>>();

function isCoveredByObservedRoot(root: HTMLElement, context: UiI18nContext): boolean {
    let current: HTMLElement | null = root;
    while (current) {
        if (observedRootsByContext.get(current)?.has(context)) return true;
        current = current.parentElement;
    }
    return false;
}

function registerObservedRoot(root: HTMLElement, context: UiI18nContext): () => void {
    let contexts = observedRootsByContext.get(root);
    if (!contexts) {
        contexts = new WeakSet();
        observedRootsByContext.set(root, contexts);
    }
    contexts.add(context);
    return () => {
        observedRootsByContext.get(root)?.delete(context);
    };
}

function disposeUiState(state: UiI18nDirectiveState, unregister?: () => void): void {
    if (state.disposed) return;
    state.disposed = true;
    state.pendingNodes.clear();
    unregister?.();
    try {
        state.stopLanguageWatch();
    } finally {
        try {
            if (state.refreshTimer !== undefined) clearTimeout(state.refreshTimer);
            state.refreshTimer = undefined;
        } finally {
            state.observer.disconnect();
        }
    }
}

/** 两种扫描入口复用同一状态构造，避免清理与新增排除规则只覆盖其中一种入口。 */
function createUiState(root: HTMLElement, context: UiI18nContext): UiI18nDirectiveState {
    const state = {} as UiI18nDirectiveState;
    state.context = context;
    state.pendingFullScan = true;
    state.pendingNodes = new Set();
    state.observer = new MutationObserver((records) => {
        if (state.context.language.value === DEFAULT_UI_LANGUAGE
            && (!state.lastScanLanguage || state.lastScanLanguage === DEFAULT_UI_LANGUAGE)) return;
        if (collectDirtyMutationNodes(records, state.pendingNodes)) {
            scheduleUiRefresh(root, state, false);
        }
    });
    state.refresh = () => scheduleUiRefresh(root, state, true);
    state.refreshQueued = false;
    state.refreshing = false;
    state.disposed = false;
    state.refreshAgain = false;
    state.text = new WeakMap();
    state.attributes = new WeakMap();
    state.stopLanguageWatch = watch([context.language, context.bundleRevision], state.refresh, {flush: 'post'});
    return state;
}

export function createUiI18nDirective(context: UiI18nContext): Directive<HTMLElement> & {dispose(): void} {
    // 部分 render 失败时 Vue 尚未拥有可卸载的根节点；插件仍须释放已经创建的指令资源。
    const states = new Map<HTMLElement, {state: UiI18nDirectiveState; unregister: () => void}>();
    let disposed = false;

    return {
        mounted(root) {
            if (disposed || isCoveredByObservedRoot(root, context)) return;
            const state = createUiState(root, context);
            const unregister = registerObservedRoot(root, context);
            states.set(root, {state, unregister});
            try {
                observeUiRoot(root, state.observer);
                state.refresh();
            } catch (error) {
                states.delete(root);
                try { disposeUiState(state, unregister); } catch { /* 保留初始化错误。 */ }
                throw error;
            }
        },
        updated(root) {
            const entry = states.get(root);
            if (!entry || entry.state.disposed) return;
            const {state} = entry;
            if (state.context.language.value === DEFAULT_UI_LANGUAGE
                && (!state.lastScanLanguage || state.lastScanLanguage === DEFAULT_UI_LANGUAGE)) return;
            const records = state.observer.takeRecords?.();
            if (records?.length && collectDirtyMutationNodes(records, state.pendingNodes)) {
                scheduleUiRefresh(root, state, false);
            }
        },
        beforeUnmount(root) {
            const entry = states.get(root);
            if (!entry) return;
            states.delete(root);
            disposeUiState(entry.state, entry.unregister);
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            const owned = Array.from(states.values());
            states.clear();
            let firstError: unknown;
            let failed = false;
            for (const {state, unregister} of owned) {
                try { disposeUiState(state, unregister); } catch (error) {
                    if (!failed) { failed = true; firstError = error; }
                }
            }
            if (failed) throw firstError;
        },
    };
}

/** 只观察明确传入的 UI 根；扩展 body 可覆盖页面 Teleport，自有 Shadow 子树不扩大到宿主。 */
export function observeUiDocument(root: HTMLElement, context: UiI18nContext): () => void {
    const state = createUiState(root, context);
    const unregister = registerObservedRoot(root, context);
    try {
        observeUiRoot(root, state.observer);
        state.refresh();
    } catch (error) {
        try { disposeUiState(state, unregister); } catch { /* 保留初始化错误。 */ }
        throw error;
    }
    return () => disposeUiState(state, unregister);
}
