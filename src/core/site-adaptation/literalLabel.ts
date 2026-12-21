/**
 * @file src/core/site-adaptation/literalLabel.ts
 * 文件职责：判定 JSON 指定范围中的字面标签，保护命令语法但保留相邻说明段。
 * 主要内容：忽略扩展副本，要求首个非空节点为 b/i 命令式标识符，其余文字只允许出现在平衡括号中。
 * 模块边界：只读取与克隆传入 DOM，不匹配站点或命令关键词，不改变宿主内容或读取配置。
 */
import {getActiveDomReadCache, getElementTagName, safeClosest, type SynchronousDomReadCache} from '../translation/dom';

// 命令、参数、路径、逗号列表，以及命令后只接 -/-- 选项的组合（可跨行）。
// 普通粗体句子的后续单词没有选项前缀，仍然进入翻译；不内置命令词表。
const literalTokenPattern = /^[\w.+/-]+(?:(?:\s*,\s*[\w.+/-]+)+|(?:\s+--?\w[\w-]*)+)?$/u;
const letterOrNumberPattern = /[\p{L}\p{N}]/u;
const literalLabelReadCache = new WeakMap<SynchronousDomReadCache, WeakMap<Element, boolean>>();
const literalTokenReadCache = new WeakMap<SynchronousDomReadCache, WeakMap<Element, boolean>>();

function readSyncCache(
    store: WeakMap<SynchronousDomReadCache, WeakMap<Element, boolean>>,
    element: Element,
    compute: () => boolean,
): boolean {
    const active = getActiveDomReadCache();
    if (!active) return compute();
    let entries = store.get(active);
    if (!entries) {
        entries = new WeakMap();
        store.set(active, entries);
    }
    const cached = entries.get(element);
    if (cached !== undefined) return cached;
    const value = compute();
    entries.set(element, value);
    return value;
}

function isOwnedArtifact(node: Node): boolean {
    return node.nodeType === 1 && (node as Element).getAttribute('data-fr-translation-owned') === 'true';
}

function isBoldOrItalic(element: Element): boolean {
    const tag = getElementTagName(element);
    return tag === 'b' || tag === 'i';
}

/** 只读提取排除扩展自有节点后的元素文本，不克隆 DOM 以避免触发自定义元素构造器或站点副作用。 */
function extractUnownedText(root: Element): string {
    const stack: Node[] = [];
    for (let index = root.childNodes.length - 1; index >= 0; index -= 1) {
        stack.push(root.childNodes[index]!);
    }
    let text = '';
    while (stack.length > 0) {
        const current = stack.pop()!;
        if (current.nodeType === 3) {
            text += (current as Text).data;
        } else if (current.nodeType === 1 && !isOwnedArtifact(current)) {
            for (let index = current.childNodes.length - 1; index >= 0; index -= 1) {
                stack.push(current.childNodes[index]!);
            }
        }
    }
    return text;
}

function computeMatchesLiteralLabel(label: Element): boolean {
    let firstElement: Element | null = null;
    let firstChildIndex = -1;
    const children = label.childNodes;
    for (let index = 0; index < children.length; index += 1) {
        const child = children[index]!;
        if (child.nodeType === 3) {
            if ((child as Text).data.trim()) return false;
            continue;
        }
        if (child.nodeType !== 1 || isOwnedArtifact(child)) continue;
        const element = child as Element;
        const text = extractUnownedText(element).trim();
        if (!text) continue;
        if (!isBoldOrItalic(element) || !literalTokenPattern.test(text)) return false;
        firstElement = element;
        firstChildIndex = index;
        break;
    }
    if (!firstElement) return false;

    let depth = 0;
    const stack: Node[] = [];
    for (let index = children.length - 1; index > firstChildIndex; index -= 1) {
        stack.push(children[index]!);
    }
    while (stack.length > 0) {
        const current = stack.pop()!;
        if (current.nodeType === 3) {
            const text = (current as Text).data;
            let nonAsciiOutside = '';
            for (let index = 0; index < text.length; index += 1) {
                const code = text.charCodeAt(index);
                if (code === 40) depth += 1;
                else if (code === 41) {
                    if (depth === 0) return false;
                    depth -= 1;
                } else if (depth === 0) {
                    if (code < 0x80) {
                        if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)) return false;
                    } else {
                        const cp = text.codePointAt(index)!;
                        if (cp > 0xFFFF) {
                            nonAsciiOutside += text.slice(index, index + 2);
                            index += 1;
                        } else {
                            nonAsciiOutside += text[index]!;
                        }
                    }
                }
            }
            if (nonAsciiOutside && letterOrNumberPattern.test(nonAsciiOutside)) return false;
        } else if (current.nodeType === 1 && !isOwnedArtifact(current)) {
            const element = current as Element;
            // 链接中的说明也属于普通文字，只跳过字面命令 b/i 子树。
            if (isBoldOrItalic(element) && literalTokenPattern.test(extractUnownedText(element).trim())) continue;
            for (let index = element.childNodes.length - 1; index >= 0; index -= 1) {
                stack.push(element.childNodes[index]!);
            }
        }
    }
    return depth === 0;
}

function matchesLiteralLabel(label: Element): boolean {
    return readSyncCache(literalLabelReadCache, label, () => computeMatchesLiteralLabel(label));
}

function matchesLiteralTokenElement(token: Element): boolean {
    return readSyncCache(literalTokenReadCache, token, () => {
        // 双语译文是附加副本；仅译文模式的 single-slot 则包含原文，必须保留。
        const ownedBilingual = '.fluent-read-bilingual-content[data-fr-translation-owned="true"]';
        if (!token.querySelector(ownedBilingual)) return literalTokenPattern.test(token.textContent!.trim());
        // 只读遍历保留原文，不克隆自定义元素以免触发构造器或站点副作用。
        const pending = Array.from(token.childNodes).reverse();
        let text = '';
        while (pending.length) {
            const node = pending.pop()!;
            if (node.nodeType === 3 || node.nodeType === 4) text += (node as CharacterData).data;
            else if (node.nodeType === 1 && !(node as Element).matches(ownedBilingual)) {
                for (let index = node.childNodes.length - 1; index >= 0; index -= 1) pending.push(node.childNodes[index]!);
            }
        }
        return literalTokenPattern.test(text.trim());
    });
}

/** 选择器仅限定检查范围；命中选择器本身不足以把完整说明段判定为标签。 */
export function isLiteralLabel(element: Element, selectors: readonly string[]): boolean {
    if (selectors.length === 0) return false;
    return selectors.some((selector) => {
        const label = safeClosest(element, selector);
        return Boolean(label && matchesLiteralLabel(label));
    });
}

/** 字面标记仍留在译文骨架中；匹配范围内的完整句子不会仅因粗体或斜体而被保护。 */
export function isLiteralToken(element: Element, selectors: readonly string[]): boolean {
    if (selectors.length === 0) return false;
    return selectors.some((selector) => {
        const token = safeClosest(element, selector);
        return Boolean(token && matchesLiteralTokenElement(token));
    });
}
