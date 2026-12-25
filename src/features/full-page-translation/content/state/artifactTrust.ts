/**
 * @file src/features/full-page-translation/content/state/artifactTrust.ts
 * 文件职责：管理双语译文工件的宿主写回熔断预算、兼容属性漂移判定及可信快照完整性复验。
 * 主要内容：提供写回手势代次与熔断预算增删查继承、roving tabindex/字体修正/ShortPixel 等无害漂移规范化比较、wrapper 外层属性校验、工件信任等级（trusted/drift/tampered）与在位归属判定。
 * 模块边界：不直接执行工件重挂、布局租约调整或状态清除；仅依赖同目录 types.ts、sourceStructureSignature.ts 与 core/translation 只读接口。
 */
import {
    collectLiveTranslationTextSlots,
    getCurrentTranslationCore,
    type TranslationScope,
} from '@/src/core/translation/public';
import {
    getTranslationOverflowGenerationIdentity,
    getTranslationSourceStructureSignature,
    isTranslationSourceStructureOverflow,
    semanticStructureClasses,
} from './sourceStructureSignature';
import {
    BILINGUAL_ARTIFACT_SELECTOR,
    MAX_BILINGUAL_ARTIFACT_REPAIRS_PER_WINDOW,
    type BilingualArtifactRejectionBudget,
    type TranslationState,
} from './types';

let bilingualArtifactRejectionBudgets = new WeakMap<HTMLElement, BilingualArtifactRejectionBudget>();
let bilingualArtifactWriteGesture = 0;

function bilingualArtifactRejectionIdentity(
    sourceText: string,
    sourceStructureSignature: string | undefined,
    translationInvocationIdentity: string | undefined,
    scope?: TranslationScope,
): string {
    return JSON.stringify([
        sourceText.replace(/[\s\u3000]+/gu, ' ').trim(),
        sourceStructureSignature ?? '',
        translationInvocationIdentity ?? '',
        scope ?? 'content',
    ]);
}

export function isBilingualArtifactHostWriteBudgetCapitulated(
    owner: HTMLElement,
    sourceText: string,
    sourceStructureSignature: string,
    translationInvocationIdentity: string | undefined,
    scope?: TranslationScope,
): boolean {
    const budget = bilingualArtifactRejectionBudgets.get(owner);
    return Boolean(budget?.capitulated && budget.identity === bilingualArtifactRejectionIdentity(
        sourceText,
        sourceStructureSignature,
        translationInvocationIdentity,
        scope,
    ) && (!isTranslationSourceStructureOverflow(sourceStructureSignature) ||
        budget.overflowGenerationIdentity === getTranslationOverflowGenerationIdentity(owner)));
}

export function hasBilingualArtifactHostWriteBudget(owner: HTMLElement): boolean {
    return bilingualArtifactRejectionBudgets.has(owner);
}

/** 每次真实 hover 手势开启新代次；同一手势内的 observer 自反馈继续共享熔断预算。 */
export function beginBilingualArtifactHostWriteGesture(): void {
    bilingualArtifactWriteGesture += 1;
}

/** 同一 owner/语义 generation 的自反馈写回有界，已熔断状态不会被下一手势自动解锁。 */
export function consumeBilingualArtifactHostWriteBudget(
    owner: HTMLElement,
    state: TranslationState,
    persistentTamper = false,
): boolean {
    const identity = bilingualArtifactRejectionIdentity(
        state.sourceText, state.sourceStructureSignature, state.translationInvocationIdentity, state.scope);
    const overflowGenerationIdentity = state.sourceOverflowGenerationIdentity;
    let budget = bilingualArtifactRejectionBudgets.get(owner);
    if (!budget || budget.identity !== identity ||
        budget.overflowGenerationIdentity !== overflowGenerationIdentity) {
        budget = {identity, overflowGenerationIdentity, repairs: 0, tamperRepairs: 0,
            gesture: bilingualArtifactWriteGesture, capitulated: false};
        bilingualArtifactRejectionBudgets.set(owner, budget);
    }
    if (budget.capitulated) return false;
    if (persistentTamper) {
        if (budget.tamperRepairs >= MAX_BILINGUAL_ARTIFACT_REPAIRS_PER_WINDOW) {
            budget.capitulated = true;
            return false;
        }
        budget.tamperRepairs += 1;
        return true;
    }
    if (budget.gesture !== bilingualArtifactWriteGesture) {
        budget.gesture = bilingualArtifactWriteGesture;
        budget.repairs = 0;
    }
    if (budget.repairs >= MAX_BILINGUAL_ARTIFACT_REPAIRS_PER_WINDOW) {
        budget.capitulated = true;
        return false;
    }
    budget.repairs += 1;
    return true;
}

export function resetBilingualArtifactHostWriteBudget(owner: HTMLElement): void {
    bilingualArtifactRejectionBudgets.delete(owner);
}

export function resetAllBilingualArtifactHostWriteBudgets(): void {
    bilingualArtifactRejectionBudgets = new WeakMap();
}

/** 整块 owner 换代时共享手势 lineage；精确 copied wrapper 不计为新的宿主拒绝。 */
export function inheritBilingualArtifactRepairBudget(
    previousOwner: HTMLElement,
    replacementOwner: HTMLElement,
    previousState: TranslationState,
    replacementState: TranslationState,
    consumeRepair: boolean | 'tamper' = true,
): boolean {
    const identity = bilingualArtifactRejectionIdentity(
        previousState.sourceText,
        previousState.sourceStructureSignature,
        previousState.translationInvocationIdentity,
        previousState.scope,
    );
    const overflowGenerationIdentity = previousState.sourceOverflowGenerationIdentity;
    const existing = bilingualArtifactRejectionBudgets.get(previousOwner);
    const budget = existing?.identity === identity &&
        existing.overflowGenerationIdentity === overflowGenerationIdentity
        ? existing
        : {identity, overflowGenerationIdentity, repairs: 0, tamperRepairs: 0,
            gesture: bilingualArtifactWriteGesture, capitulated: false};
    bilingualArtifactRejectionBudgets.set(replacementOwner, budget);
    if (budget.capitulated) return false;
    return consumeRepair === false || consumeBilingualArtifactHostWriteBudget(
        replacementOwner,
        replacementState,
        consumeRepair === 'tamper',
    );
}

export function currentBilingualSourceStructureMatches(
    node: HTMLElement,
    state: TranslationState,
): boolean {
    if (isTranslationSourceStructureOverflow(state.sourceStructureSignature)) {
        return getTranslationOverflowGenerationIdentity(node) === state.sourceOverflowGenerationIdentity;
    }
    let currentSourceNodes: Text[] | undefined;
    if (state.syntheticSegment) {
        currentSourceNodes = collectLiveTranslationTextSlots(
            node,
            getCurrentTranslationCore(state.scope).shouldStayOriginal,
            node,
            getCurrentTranslationCore(state.scope).textOptions({
                allowTopLevelApplicationShell: state.allowTopLevelApplicationShell, protectedElement: node,
            }),
        ).map((slot) => slot.node);
    }
    const matches = getTranslationSourceStructureSignature(
        node,
        state.allowTopLevelApplicationShell === true,
        currentSourceNodes,
        state.scope,
    ) === state.sourceStructureSignature;
    if (matches && currentSourceNodes) {
        state.sourceTextNodes = currentSourceNodes;
        state.syntheticSourceNodes = Array.from(node.childNodes).filter((child) =>
            child.nodeType !== 1 || !(child as Element).matches('[data-fr-translation-owned="true"]'));
    }
    return matches;
}

/**
 * roving tabindex 组件会为新出现的链接补写 -1/0。它不改变译文、链接目的地
 * 或可见性，不能被当成宿主删除译文。Font Rendering 的粗体修正会在
 * wrapper 及行内后代添加 ultimate-bold-correct 属性或 class；这同样只是字体标记。
 * ShortPixel 也会给新插入的译文及其后代补写值为 1 的 data-spai-bg-prepared；
 * 该扫描标记不改变正文，不能让每次插入都消耗译文修复预算。只在精确 HTML
 * 不同时克隆比较。漂移判定可额外忽略链接 title 的增删改，
 * 但 href、事件、可见性与其他属性仍须保持，不能把所有属性变化都当作页面装饰。
 */
function normalizeHostDriftClass(value: string | null): string | null {
    if (value === null || !value.includes('ultimate-bold-correct')) return value;
    const tokens = value.split(/\s+/u).filter((token) => token && token !== 'ultimate-bold-correct');
    return tokens.length > 0 ? tokens.join(' ') : null;
}

function normalizedElementDriftAttributes(
    element: Element,
    allowLinkTitleDrift: boolean,
): Map<string, string> | null {
    const isAnchor = element.localName === 'a' && element.hasAttribute('href');
    const result = new Map<string, string>();
    const attrs = element.attributes;
    for (let i = 0; i < attrs.length; i += 1) {
        const attr = attrs[i]!;
        const name = attr.name;
        const value = attr.value;
        if (name === 'data-spai-bg-prepared' && value === '1') continue;
        if (name === 'data-fr-bilingual-sentence-formula') continue;
        if (allowLinkTitleDrift && isAnchor && name === 'title') continue;
        if (name === 'ultimate-bold-correct' && value === '') continue;
        if (name === 'tabindex' && isAnchor) {
            if (value !== '-1' && value !== '0') return null;
            continue;
        }
        if (name === 'class') {
            const normalized = normalizeHostDriftClass(value);
            if (normalized !== null) result.set(name, normalized);
            continue;
        }
        result.set(name, value);
    }
    return result;
}

function bilingualContentMatchesWithHostTabOrder(
    artifact: HTMLElement,
    state: TranslationState,
    allowLinkTitleDrift = false,
): boolean {
    if (state.bilingualHTML === undefined) return false;
    if (artifact.innerHTML === state.bilingualHTML) return true;
    const template = state.bilingualContentTemplate;
    if (!template || template.innerHTML !== state.bilingualHTML) return false;
    const stack: Array<[Node, Node]> = [];
    if (artifact.childNodes.length !== template.childNodes.length) return false;
    for (let i = artifact.childNodes.length - 1; i >= 0; i -= 1) {
        stack.push([artifact.childNodes[i]!, template.childNodes[i]!]);
    }
    while (stack.length > 0) {
        const [left, right] = stack.pop()!;
        if (left.nodeType !== right.nodeType) return false;
        if (left.nodeType === 3 || left.nodeType === 4 || left.nodeType === 8) {
            if (left.nodeValue !== right.nodeValue) return false;
            continue;
        }
        if (left.nodeType !== 1) continue;
        const leftEl = left as Element;
        const rightEl = right as Element;
        if (leftEl.namespaceURI !== rightEl.namespaceURI || leftEl.localName !== rightEl.localName) return false;
        const leftAttrs = normalizedElementDriftAttributes(leftEl, allowLinkTitleDrift);
        const rightAttrs = normalizedElementDriftAttributes(rightEl, allowLinkTitleDrift);
        if (!leftAttrs || !rightAttrs || leftAttrs.size !== rightAttrs.size) return false;
        for (const [name, value] of leftAttrs) {
            if (rightAttrs.get(name) !== value) return false;
        }
        if (leftEl.childNodes.length !== rightEl.childNodes.length) return false;
        for (let i = leftEl.childNodes.length - 1; i >= 0; i -= 1) {
            stack.push([leftEl.childNodes[i]!, rightEl.childNodes[i]!]);
        }
    }
    return true;
}

export function isTrustedBilingualArtifactWithHostClass(
    artifact: HTMLElement,
    state: TranslationState,
): boolean {
    return bilingualContentMatchesWithHostTabOrder(artifact, state) &&
        bilingualWrapperAttributesMatch(artifact, state);
}

/**
 * 仅链接提示和已有焦点/字体兼容标记可以漂移。宿主可能只改译文副本的 href
 * 或隐藏属性而不改原文，此时来源签名不会变化，必须继续修复，不能等待源文重放。
 */
function bilingualContentMatchesSnapshot(artifact: HTMLElement, state: TranslationState): boolean {
    return bilingualContentMatchesWithHostTabOrder(artifact, state, true);
}

/**
 * wrapper 自身的标记与 lang/dir/translate/style 等外层属性仍与可信快照一致。
 * 外层属性决定译文语义与所有权，被改写仍按篡改处理；容忍只覆盖 wrapper
 * **内部**复制链接的提示属性漂移。
 */
function bilingualWrapperAttributesMatch(artifact: HTMLElement, state: TranslationState): boolean {
    const template = state.bilingualContentTemplate;
    if (!template || !artifact.matches(BILINGUAL_ARTIFACT_SELECTOR)) return false;
    // 模板外层与自身比较恒真；内容快照和复制工件复验仍由原有路径执行。
    if (artifact === template) return true;
    const templateAttributes = new Map(Array.from(template.attributes, ({name, value}) => [name, value]));
    for (const {name, value} of Array.from(artifact.attributes)) {
        if (name === 'ultimate-bold-correct' && value === '') continue;
        if (name === 'data-spai-bg-prepared' && value === '1') continue;
        if (name !== 'class' && templateAttributes.get(name) !== value) return false;
    }
    for (const [name, value] of templateAttributes) {
        if (name === 'ultimate-bold-correct' && value === '') continue;
        if (name === 'data-spai-bg-prepared' && value === '1') continue;
        if (name !== 'class' && artifact.getAttribute(name) !== value) return false;
    }
    const trustedClasses = new Set(Array.from(template.classList).filter((name) => name !== 'ultimate-bold-correct'));
    if (Array.from(trustedClasses).some((name) => !artifact.classList.contains(name))) return false;
    const addedClasses = Array.from(artifact.classList).filter((name) => !trustedClasses.has(name));
    return !addedClasses.some((name) => name.startsWith('fluent-read-') ||
        semanticStructureClasses(name).length > 0);
}

/**
 * 工件信任等级：'trusted' 与提交快照及已有兼容例外一致；'drift' 仅多出链接
 * title 漂移，其他属性、结构和文本仍与可信模板一致；其余按篡改处理。
 */
export function bilingualArtifactTrust(
    artifact: HTMLElement,
    state: TranslationState,
): 'trusted' | 'drift' | 'tampered' {
    if (isTrustedBilingualArtifactWithHostClass(artifact, state)) return 'trusted';
    return bilingualWrapperAttributesMatch(artifact, state) &&
        bilingualContentMatchesSnapshot(artifact, state) ? 'drift' : 'tampered';
}

/**
 * 工件归属与在位：wrapper 仍是本代的直属工件且仍然挂载。用于区分两种情形——
 * “工件漂移但仍是我们的”（可本地重建）与“工件被移除或替换”。
 */
export function isOwnedBilingualArtifactAttached(node: HTMLElement, state: TranslationState): boolean {
    const wrapper = state.bilingualContent;
    if (!wrapper || wrapper.parentNode !== node || !wrapper.isConnected) return false;
    if (!wrapper.matches(BILINGUAL_ARTIFACT_SELECTOR)) return false;
    const directWrappers = Array.from(node.children).filter((child) =>
        child.matches(BILINGUAL_ARTIFACT_SELECTOR));
    return directWrappers.length === 1 && directWrappers[0] === wrapper;
}

/**
 * 宿主把工件改写成了“属性漂移”形态：外层属性完好，内部只发生链接提示属性变化。
 * 站点脚本会在指针划过译文里的链接时反复增删 title，按篡改处理就会与站点互相
 * 覆盖，最终耗尽持久预算并撤下译文；这类写入必须按当前工件保留。
 */
export function isBilingualArtifactDriftOnly(node: HTMLElement, state: TranslationState): boolean {
    if (state.phase !== 'translated' || state.mode !== 'bilingual' || state.kind !== 'content') return false;
    const wrapper = state.bilingualContent;
    return Boolean(wrapper && isOwnedBilingualArtifactAttached(node, state) &&
        bilingualArtifactTrust(wrapper, state) === 'drift');
}
