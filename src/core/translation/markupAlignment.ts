/**
 * @file src/core/translation/markupAlignment.ts
 * 文件职责：实现网页与文档段落的行内 HTML 标记保护槽位编码、翻译结果标记对齐校验与安全 DOM 投影回写算法。
 * 主要内容：将段落克隆树中的可译行内标签（<a>/<em>/<strong>/<span> 等）编码为 <gN>...</gN> 占位协议，并将 <code>/translate="no" 等保护元素编码为不可译原子槽 <gN/>；校验译文标记配对、嵌套合法性、原子槽不可篡改性与可见槽非空性，在校验通过时零 innerHTML 地投影回原节点并完整保留全部属性，在标记错乱或丢失时确定性降级为纯文本并记录诊断原因。
 * 模块边界：纯核心算法模块，不读取全局 window/document 或用户配置，不发起网络或 Worker 请求，所有 DOM 节点创建仅通过调用方传入克隆树的 ownerDocument 完成。
 */

import {normalizeDocumentInlineMarkers, stripDocumentInlineMarkers} from './documentInlineMarkers';

export type InlineMarkupKind = 'inline' | 'protected-atom';

export interface IndexedInlineTag {
    readonly id: number;
    readonly tagName: string;
    readonly kind: InlineMarkupKind;
    readonly parentId: number | null;
    readonly hasVisibleText: boolean;
    readonly sourceText: string;
}

export interface EncodedInlineMarkup {
    readonly serialized: string;
    readonly plainDetectionText: string;
    readonly tags: readonly IndexedInlineTag[];
    readonly tagNodes: ReadonlyMap<number, Element>;
    readonly sourceHash: string;
}

export type MarkupProjectionFailureReason =
    | 'missing-tag'
    | 'invalid-nesting'
    | 'empty-visible-slot'
    | 'unbalanced'
    | 'protected-atom-mutated';

export interface MarkupProjectionValidation {
    readonly ok: boolean;
    readonly normalized?: string;
    readonly reason?: MarkupProjectionFailureReason;
    readonly diagnostic?: string;
}

export interface MarkupProjectionOutcome {
    readonly projected: boolean;
    readonly fallbackApplied: boolean;
    readonly normalized?: string;
    readonly plainText: string;
    readonly reason?: MarkupProjectionFailureReason;
    readonly diagnostic?: string;
}

const TRANSLATABLE_INLINE_TAGS = new Set([
    'A', 'ABBR', 'B', 'BDI', 'BDO', 'CITE', 'DEL', 'DFN', 'EM',
    'I', 'INS', 'MARK', 'Q', 'S', 'SMALL', 'SPAN', 'STRONG', 'SUB', 'SUP', 'TIME', 'U',
]);

const PROTECTED_ATOM_TAGS = new Set([
    'BR', 'BUTTON', 'CODE', 'IMG', 'INPUT', 'KBD', 'MATH', 'NOSCRIPT',
    'PRE', 'SAMP', 'SCRIPT', 'STYLE', 'SVG', 'VAR', 'WBR',
]);

const VISIBLE_CHAR_PATTERN = /[^\s\p{Cc}\p{Default_Ignorable_Code_Point}]/u;
const MARKER_TOKEN_PATTERN = /<(\/?)g(\d+)(\/?)>/gu;

function hasVisibleCharacters(text: string): boolean {
    return VISIBLE_CHAR_PATTERN.test(text);
}

/** 轻量确定性 FNV-1a 哈希，用于为编码后的行内结构生成稳定指纹。 */
function computeStableHash(input: string): string {
    let hash = 0x811c9dc5;
    for (let index = 0; index < input.length; index++) {
        hash ^= input.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

function isProtectedElement(element: Element): boolean {
    const tag = element.tagName.toUpperCase();
    if (PROTECTED_ATOM_TAGS.has(tag)) return true;
    const translateAttr = element.getAttribute('translate');
    if (translateAttr && translateAttr.toLowerCase() === 'no') return true;
    if (element.classList?.contains('notranslate')) return true;
    return !TRANSLATABLE_INLINE_TAGS.has(tag);
}

/**
 * 将段落克隆 DOM 中的行内标签编码为受控 <gN>...</gN> / <gN/> 协议文本。
 * 调用方应传入脱离宿主的克隆节点（例如 TranslationSourceSnapshot.clone），本函数不修改宿主节点。
 */
export function encodeInlineMarkup(root: Element): EncodedInlineMarkup {
    const tags: IndexedInlineTag[] = [];
    const tagNodes = new Map<number, Element>();
    let nextId = 0;

    function visitChildren(parent: Node, parentId: number | null): {serialized: string; plain: string} {
        let serialized = '';
        let plain = '';
        for (const child of Array.from(parent.childNodes)) {
            if (child.nodeType === 3) {
                const value = (child as Text).data;
                serialized += value;
                plain += value;
                continue;
            }
            if (child.nodeType !== 1) continue;
            const element = child as Element;
            const id = ++nextId;
            const tagName = element.tagName.toUpperCase();
            tagNodes.set(id, element);

            if (isProtectedElement(element)) {
                const sourceText = element.textContent || '';
                tags.push({
                    id,
                    tagName,
                    kind: 'protected-atom',
                    parentId,
                    hasVisibleText: hasVisibleCharacters(sourceText),
                    sourceText,
                });
                serialized += `<g${id}/>`;
                if (sourceText) plain += sourceText;
                continue;
            }

            const inner = visitChildren(element, id);
            tags.push({
                id,
                tagName,
                kind: 'inline',
                parentId,
                hasVisibleText: hasVisibleCharacters(inner.plain),
                sourceText: inner.plain,
            });
            serialized += `<g${id}>${inner.serialized}</g${id}>`;
            plain += inner.plain;
        }
        return {serialized, plain};
    }

    const result = visitChildren(root, null);
    tags.sort((left, right) => left.id - right.id);
    return {
        serialized: result.serialized,
        plainDetectionText: result.plain,
        tags,
        tagNodes,
        sourceHash: computeStableHash(result.serialized),
    };
}

/**
 * 校验翻译结果中的 <gN> 标记是否与源编码结构严格对齐。
 * 允许兄弟标签按译文语序重排，但强制保持标签集合完整、父子嵌套合法、保护原子槽未被篡改且可见槽非空。
 */
export function validateProjectedMarkup(
    encoded: EncodedInlineMarkup,
    translated: string,
): MarkupProjectionValidation {
    if (encoded.tags.length === 0) {
        const cleaned = stripDocumentInlineMarkers(translated);
        return {ok: true, normalized: cleaned};
    }

    const expectedById = new Map<number, IndexedInlineTag>(
        encoded.tags.map(tag => [tag.id, tag]),
    );
    const normalizedRaw = normalizeDocumentInlineMarkers(translated);
    // 将翻译器把原子槽写成空成对标签 <g2></g2> 规整为 <g2/>。
    const normalized = normalizedRaw.replace(/<g(\d+)>\s*<\/g\1>/gu, (pair, rawId: string) => {
        const id = Number(rawId);
        return expectedById.get(id)?.kind === 'protected-atom' ? `<g${id}/>` : pair;
    });

    const stack: Array<{id: number; hasVisible: boolean}> = [];
    const seenCounts = new Map<number, number>();
    let cursor = 0;

    for (const match of normalized.matchAll(MARKER_TOKEN_PATTERN)) {
        const segment = normalized.slice(cursor, match.index);
        if (stack.length > 0 && hasVisibleCharacters(segment)) {
            stack[stack.length - 1]!.hasVisible = true;
        }
        cursor = match.index + match[0].length;

        const [, closingSlash, rawId, selfClosingSlash] = match;
        const id = Number(rawId);
        const expected = expectedById.get(id);
        if (!Number.isSafeInteger(id) || id <= 0 || !expected || (closingSlash && selfClosingSlash)) {
            return {
                ok: false,
                reason: 'unbalanced',
                diagnostic: `unexpected or unknown inline marker ${match[0]}`,
            };
        }

        if (closingSlash) {
            const top = stack.pop();
            if (!top || top.id !== id) {
                return {
                    ok: false,
                    reason: 'unbalanced',
                    diagnostic: `mismatched closing marker </g${id}>`,
                };
            }
            if (expected.kind === 'protected-atom') {
                return {
                    ok: false,
                    reason: 'protected-atom-mutated',
                    diagnostic: `protected atom <g${id}/> must not wrap translated text`,
                };
            }
            if (expected.hasVisibleText && !top.hasVisible) {
                return {
                    ok: false,
                    reason: 'empty-visible-slot',
                    diagnostic: `inline marker <g${id}> lost all visible text`,
                };
            }
            if (top.hasVisible && stack.length > 0) {
                stack[stack.length - 1]!.hasVisible = true;
            }
            continue;
        }

        const currentParentId = stack.length > 0 ? stack[stack.length - 1]!.id : null;
        if (expected.parentId !== currentParentId) {
            return {
                ok: false,
                reason: 'invalid-nesting',
                diagnostic: `marker <g${id}> expected parent ${expected.parentId ?? 'root'} but got ${currentParentId ?? 'root'}`,
            };
        }

        const count = (seenCounts.get(id) ?? 0) + 1;
        if (count > 1) {
            return {
                ok: false,
                reason: 'invalid-nesting',
                diagnostic: `duplicate marker <g${id}> in translation output`,
            };
        }
        seenCounts.set(id, count);

        if (selfClosingSlash) {
            if (expected.kind !== 'protected-atom') {
                return {
                    ok: false,
                    reason: 'empty-visible-slot',
                    diagnostic: `translatable marker <g${id}> collapsed to self-closing tag`,
                };
            }
            if (expected.hasVisibleText && stack.length > 0) {
                stack[stack.length - 1]!.hasVisible = true;
            }
        } else {
            stack.push({id, hasVisible: false});
        }
    }

    if (stack.length > 0) {
        return {
            ok: false,
            reason: 'unbalanced',
            diagnostic: `unclosed inline marker <g${stack[stack.length - 1]!.id}>`,
        };
    }

    for (const tag of encoded.tags) {
        if ((seenCounts.get(tag.id) ?? 0) !== 1) {
            return {
                ok: false,
                reason: 'missing-tag',
                diagnostic: `missing inline marker <g${tag.id}>`,
            };
        }
    }

    return {ok: true, normalized};
}

function clearElementChildren(element: Element): void {
    while (element.firstChild) {
        element.removeChild(element.firstChild);
    }
}

/**
 * 将经过对齐校验的译文投影回克隆 DOM，完整保留原行内标签（<a>/<code>/<em>/<strong> 等）与属性；
 * 若校验失败则确定性降级为纯文本并返回诊断原因，绝不注入任意 HTML 或抛出未捕获异常。
 */
export function projectMarkupToClone(
    clone: Element,
    encoded: EncodedInlineMarkup,
    translated: string,
): MarkupProjectionOutcome {
    const doc = clone.ownerDocument;
    const validation = validateProjectedMarkup(encoded, translated);
    const plainText = stripDocumentInlineMarkers(translated);

    if (!validation.ok) {
        clearElementChildren(clone);
        clone.appendChild(doc.createTextNode(plainText));
        return {
            projected: false,
            fallbackApplied: true,
            plainText,
            reason: validation.reason,
            diagnostic: validation.diagnostic,
        };
    }

    const normalized = validation.normalized!;
    if (encoded.tags.length === 0) {
        clearElementChildren(clone);
        clone.appendChild(doc.createTextNode(normalized));
        return {
            projected: true,
            fallbackApplied: false,
            normalized,
            plainText: normalized,
        };
    }

    // 预先浅克隆可译行内壳节点（保留全部属性），深克隆保护原子节点（保留 <code> 等内部结构）。
    const tagById = new Map<number, IndexedInlineTag>(encoded.tags.map(tag => [tag.id, tag]));
    const containerStack: Element[] = [];
    const fragment = doc.createDocumentFragment();
    let cursor = 0;

    const appendNode = (node: Node) => {
        const target = containerStack.length > 0 ? containerStack[containerStack.length - 1]! : fragment;
        target.appendChild(node);
    };

    for (const match of normalized.matchAll(MARKER_TOKEN_PATTERN)) {
        const textChunk = normalized.slice(cursor, match.index);
        if (textChunk) appendNode(doc.createTextNode(textChunk));
        cursor = match.index + match[0].length;

        const [, closingSlash, rawId, selfClosingSlash] = match;
        const id = Number(rawId);
        if (closingSlash) {
            containerStack.pop();
            continue;
        }

        const sourceNode = encoded.tagNodes.get(id)!;
        const meta = tagById.get(id)!;
        if (selfClosingSlash || meta.kind === 'protected-atom') {
            appendNode(sourceNode.cloneNode(true));
        } else {
            const shell = sourceNode.cloneNode(false) as Element;
            appendNode(shell);
            containerStack.push(shell);
        }
    }

    const trailing = normalized.slice(cursor);
    if (trailing) appendNode(doc.createTextNode(trailing));

    clearElementChildren(clone);
    clone.appendChild(fragment);

    return {
        projected: true,
        fallbackApplied: false,
        normalized,
        plainText,
    };
}
