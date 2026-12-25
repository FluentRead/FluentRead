/**
 * @file src/features/full-page-translation/content/state/sourceStructureSignature.ts
 * 文件职责：计算翻译来源节点在忽略装饰属性后的有界结构指纹，并在结构预算溢出时提供惰性克隆身份校验与脏标记判定。
 * 主要内容：实现双 32 位流式结构哈希签名、语义可见性样式与类名提取、溢出态身份生成与文本槽重绑定，以及判断 MutationRecord 是否落在扩展工件内或污染溢出 owner。
 * 模块边界：仅执行只读结构分析与溢出 owner 的脏标记更新，不创建/删除 DOM 节点也不调度观察器；依赖同目录 types.ts、mutationObservation 与 core/translation 只读工具。
 */
import {
    createSynchronousDomReadCache,
    getActiveDomReadCache,
    isTranslationTooltip,
    withSynchronousDomReadCache,
} from '@/src/core/translation/dom';
import {cloneTranslationElementInert} from '@/src/core/translation/inertClone';
import {isIdentifierLikeText, isTranslationTextNodeProtected} from '@/src/core/translation/text';
import {
    collectLiveTranslationTextSlots,
    createTranslationTextProtectionCache,
    getCurrentTranslationCore,
    type TranslationScope,
    type TranslationTextProtectionCache,
} from '@/src/core/translation/public';
import {allMutationNodesMatch} from '../mutationObservation';
import {
    OUTPUT_OMITTED_TAGS,
    SOURCE_STRUCTURE_ATTRIBUTES,
    SOURCE_STRUCTURE_CHARACTER_BUDGET,
    SOURCE_STRUCTURE_DEPTH_BUDGET,
    SOURCE_STRUCTURE_NODE_BUDGET,
    SOURCE_STRUCTURE_OVERFLOW,
    type TranslationState,
} from './types';

/**
 * class/style/data-* 等展示性抖动不应使译文失效；标签层级、文本位置、
 * href/title 以及会复制到译文骨架的 code/notranslate/公式内容必须保持。
 */
export function getTranslationSourceStructureSignature(
    node: HTMLElement,
    allowTopLevelApplicationShell = false,
    sourceTextNodes?: readonly Text[],
    scope?: TranslationScope,
    protectionCache: TranslationTextProtectionCache = createTranslationTextProtectionCache(),
): string {
    if ((node as Node).nodeType !== 1 || !node.childNodes) return node.innerHTML;
    return withSynchronousDomReadCache(
        getActiveDomReadCache() ?? createSynchronousDomReadCache(),
        () => {
            // 双 32 位哈希流式累积（带长度与类型标签定界），避免构造/保留最高 131 KB 的 JSON 数组字符串。
            let h1 = 0x811c9dc5;
            let h2 = 0x9e3779b1;
            let tokenCount = 0;
            let tokenCharacters = 0;
            const mixChar = (code: number): void => {
                h1 = Math.imul(h1 ^ code, 0x01000193);
                h2 = Math.imul(h2 ^ ((code << 7) | (code >>> 25)), 0x85ebca6b);
            };
            const mixString = (value: string): void => {
                mixChar(value.length);
                for (let i = 0; i < value.length; i += 1) {
                    mixChar(value.charCodeAt(i));
                }
                mixChar(0xfffe);
            };
            const pushSingle = (token: string): boolean => {
                tokenCharacters += token.length;
                if (tokenCharacters > SOURCE_STRUCTURE_CHARACTER_BUDGET) return false;
                mixChar(1);
                mixString(token);
                tokenCount += 1;
                return true;
            };
            const pushPair = (kind: string, value: string): boolean => {
                tokenCharacters += kind.length + value.length;
                if (tokenCharacters > SOURCE_STRUCTURE_CHARACTER_BUDGET) return false;
                mixChar(2);
                mixString(kind);
                mixString(value);
                tokenCount += 1;
                return true;
            };
            const protectionOptions = getCurrentTranslationCore(scope).textOptions({
                allowTopLevelApplicationShell, protectedElement: node,
            });
            const translatableTextNodes = sourceTextNodes ? new WeakSet(sourceTextNodes) : undefined;
            const shouldStayOriginal = getCurrentTranslationCore(scope).shouldStayOriginal;
            const rootInPre = Boolean(node.parentElement?.closest('pre, textarea'));
            type PendingNode = {current: Node; depth: number; inPre: boolean; close?: string};
            const pending: PendingNode[] = [{current: node, depth: 0, inPre: rootInPre}];
            let visited = 0;
            while (pending.length > 0) {
                const {current, depth, inPre, close} = pending.pop()!;
                if (close) {
                    if (!pushSingle(close)) return SOURCE_STRUCTURE_OVERFLOW;
                    continue;
                }
                visited += 1;
                if (visited > SOURCE_STRUCTURE_NODE_BUDGET || depth > SOURCE_STRUCTURE_DEPTH_BUDGET) {
                    return SOURCE_STRUCTURE_OVERFLOW;
                }
                if (current.nodeType === 3) {
                    const raw = (current as Text).data;
                    if (raw.length > SOURCE_STRUCTURE_CHARACTER_BUDGET - tokenCharacters) {
                        return SOURCE_STRUCTURE_OVERFLOW;
                    }
                    const collapsed = raw.replace(/[\s\u3000]+/gu, ' ');
                    const text = raw !== collapsed && inPre ? raw : collapsed;
                    if (text && !pushPair(
                        raw.trim().length === 0
                            ? 'whitespace'
                            : translatableTextNodes
                            ? (translatableTextNodes.has(current as Text) ? 'text' : 'protected-text')
                            // 普通 owner 与捕获的 provider 槽采用相同的 Text 政策。只检查
                            // parent 会把独立数字或链接标识符误记为正文，使重放永不收敛。
                            : (!isTranslationTextNodeProtected(
                                current as Text,
                                shouldStayOriginal,
                                undefined,
                                protectionOptions,
                                protectionCache,
                            // Text 保护检查为 false 时已保证 parentElement 存在。
                            ) && !(isIdentifierLikeText(raw) &&
                                (current as Text).parentElement!.closest('a[href]')) ? 'text' : 'protected-text'),
                        text,
                    )) return SOURCE_STRUCTURE_OVERFLOW;
                    continue;
                }
                if (current.nodeType !== 1) continue;
                const element = current as Element;
                if (element !== node && (isTranslationTooltip(element) || element.matches('[data-fr-translation-owned="true"]'))) continue;
                if (element !== node && OUTPUT_OMITTED_TAGS.has(element.localName)) {
                    if (!pushSingle('omitted:' + (element.namespaceURI ?? '') + ':' + element.localName)) return SOURCE_STRUCTURE_OVERFLOW;
                    continue;
                }
                if (!pushSingle('open:' + (element.namespaceURI ?? '') + ':' + element.localName)) return SOURCE_STRUCTURE_OVERFLOW;
                for (const name of SOURCE_STRUCTURE_ATTRIBUTES) {
                    const value = element.getAttribute(name);
                    if (value !== null && !pushPair(name, value)) return SOURCE_STRUCTURE_OVERFLOW;
                }
                const semanticClasses = ['notranslate', 'sr-only', 'visually-hidden']
                    .filter((name) => element.classList.contains(name));
                if (semanticClasses.length > 0 &&
                    !pushPair('semantic-class', semanticClasses.join(' '))) return SOURCE_STRUCTURE_OVERFLOW;
                if (pending.length + current.childNodes.length > SOURCE_STRUCTURE_NODE_BUDGET) {
                    return SOURCE_STRUCTURE_OVERFLOW;
                }
                const nextInPre = inPre || element.localName === 'pre' || element.localName === 'textarea';
                pending.push({current, depth, inPre: nextInPre, close: 'close:' + element.localName});
                for (let index = current.childNodes.length - 1; index >= 0; index -= 1) {
                    const child = current.childNodes.item(index);
                    if (child) pending.push({current: child, depth: depth + 1, inPre: nextInPre});
                }
            }
            // 终混确保尾位差异充分扩散至两个 32 位通道。
            h1 ^= h1 >>> 16; h1 = Math.imul(h1, 0x85ebca6b); h1 ^= h1 >>> 13; h1 = Math.imul(h1, 0xc2b2ae35); h1 ^= h1 >>> 16;
            h2 ^= h2 >>> 16; h2 = Math.imul(h2, 0xc2b2ae35); h2 ^= h2 >>> 13; h2 = Math.imul(h2, 0x85ebca6b); h2 ^= h2 >>> 16;
            return `s64:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}:${tokenCount}`;
        },
    );
}

export function isTranslationSourceStructureOverflow(signature: string | undefined): boolean {
    return signature === SOURCE_STRUCTURE_OVERFLOW;
}

export function semanticStructureClasses(value: string | null): string {
    if (!value) return '';
    const names = new Set(value.split(/\s+/u));
    return [
        'notranslate', 'sr-only', 'visually-hidden',
        'MathJax_Display', 'MathJax', 'MathJax_Preview', 'katex',
    ].filter((name) => names.has(name)).join(' ');
}

const semanticVisibilityProbes = new WeakMap<Document, HTMLSpanElement>();
const SEMANTIC_VISIBILITY_STYLE_HINT = /display|visibility|\ball\b|\\/iu;

export function semanticVisibilityStyleValues(
    element: Element,
    value: string | null,
): {display: string; visibility: string} {
    if (!value || !SEMANTIC_VISIBILITY_STYLE_HINT.test(value)) {
        return {display: '', visibility: ''};
    }
    const ownerDocument = element.ownerDocument;
    let probe = semanticVisibilityProbes.get(ownerDocument);
    if (!probe) {
        probe = ownerDocument.createElement('span');
        semanticVisibilityProbes.set(ownerDocument, probe);
    }
    probe.setAttribute('style', value);
    return {display: probe.style.display, visibility: probe.style.visibility};
}

export function semanticVisibilityStyle(element: Element, value: string | null): string {
    const {display, visibility} = semanticVisibilityStyleValues(element, value);
    return `${display}\0${visibility}`;
}

export function getTranslationOverflowGenerationIdentity(
    owner: HTMLElement,
): string {
    const clone = cloneTranslationElementInert(owner);
    Array.from(clone.querySelectorAll('[data-fr-translation-owned="true"]'))
        .forEach((artifact) => artifact.remove());
    Array.from(clone.querySelectorAll<HTMLElement>('*')).forEach((element) => {
        const semanticClasses = semanticStructureClasses(element.getAttribute('class'));
        if (semanticClasses) element.setAttribute('class', semanticClasses);
        else element.removeAttribute('class');
        const semanticStyle = semanticVisibilityStyleValues(element, element.getAttribute('style'));
        element.removeAttribute('style');
        if (semanticStyle.display) element.style.display = semanticStyle.display;
        if (semanticStyle.visibility) element.style.visibility = semanticStyle.visibility;
    });
    return JSON.stringify([
        clone.innerHTML,
        SOURCE_STRUCTURE_ATTRIBUTES.map((name) => [name, owner.getAttribute(name)]),
        semanticStructureClasses(owner.getAttribute('class')),
        semanticVisibilityStyle(owner, owner.getAttribute('style')),
    ]);
}

export function isWithinTranslationArtifact(node: Node, state: TranslationState): boolean {
    return [state.spinner, state.settledSpinner, state.bilingualContent, state.retryWrapper]
        .some((artifact) => Boolean(artifact && (node === artifact || artifact.contains(node))));
}

export function rebindOverflowSourceTextNodes(owner: HTMLElement, state: TranslationState): void {
    const protectionOptions = getCurrentTranslationCore(state.scope).textOptions({
        allowTopLevelApplicationShell: state.allowTopLevelApplicationShell, protectedElement: owner,
    });
    state.sourceTextNodes = collectLiveTranslationTextSlots(
        owner,
        getCurrentTranslationCore(state.scope).shouldStayOriginal,
        state.syntheticSegment ? owner : undefined,
        protectionOptions,
    ).map((slot) => slot.node);
}

export function dirtyOverflowOwnerForMutation(
    owner: HTMLElement,
    state: TranslationState,
    mutation: MutationRecord,
): boolean | undefined {
    if (state.phase !== 'translated' || state.mode !== 'bilingual' || state.kind !== 'content' ||
        !isTranslationSourceStructureOverflow(state.sourceStructureSignature)) return;
    if (isWithinTranslationArtifact(mutation.target, state)) return false;
    if (mutation.type === 'childList' &&
        allMutationNodesMatch(mutation, (node) => isWithinTranslationArtifact(node, state))) return false;
    if (mutation.type === 'attributes' && mutation.attributeName === 'style' &&
        semanticVisibilityStyle(mutation.target as Element, mutation.oldValue) ===
            semanticVisibilityStyle(mutation.target as Element,
                (mutation.target as Element).getAttribute('style'))) return false;
    if (mutation.type === 'attributes' && mutation.attributeName === 'class' &&
        semanticStructureClasses(mutation.oldValue) ===
            semanticStructureClasses((mutation.target as Element).getAttribute('class'))) return false;
    if (getTranslationOverflowGenerationIdentity(owner) === state.sourceOverflowGenerationIdentity) {
        rebindOverflowSourceTextNodes(owner, state);
        return false;
    }
    state.sourceStructureDirty = true;
    return true;
}
