/**
 * @file src/features/full-page-translation/content/state/ownershipIndex.ts
 * 文件职责：维护翻译目标节点的 WeakMap 状态存储、活动节点弱引用集合、反向所有权索引与状态变更订阅通知。
 * 主要内容：提供节点状态查询与遍历、基于 WeakRef 的增量反向索引增删改、移除子树所有者枚举、组合树范围盘点、坐标点已译候选恢复以及容错的状态变更广播机制。
 * 模块边界：仅管理内存索引与只读查询，不执行 DOM 写入、样式租约操作、布局观察或原文恢复；仅依赖同目录 types.ts 与 core/translation 类型。
 */
import type {TranslationCandidate} from '@/src/core/translation/public';
import {
    SOURCE_MUTATION_ANCESTOR_DEPTH_BUDGET,
    type TranslationState,
    type TranslationStateChangeListener,
} from './types';

export const states = new WeakMap<HTMLElement, TranslationState>();
// 反向所有权索引让移除处理只遍历受影响子树；WeakRef 不会为索引额外延长 DOM 节点生命周期。
export const activeNodeRefs = new Set<WeakRef<HTMLElement>>();
export const activeRefsByNode = new WeakMap<HTMLElement, WeakRef<HTMLElement>>();
const ownersByIndexedNode = new WeakMap<Node, Set<WeakRef<HTMLElement>>>();
const indexedNodesByOwner = new WeakMap<HTMLElement, Set<Node>>();
const translationStateChangeListeners = new Set<TranslationStateChangeListener>();

export function forEachActiveNode(callback: (node: HTMLElement, state: TranslationState) => void): void {
    for (const ref of activeNodeRefs) {
        const node = ref.deref();
        if (!node) {
            activeNodeRefs.delete(ref);
            continue;
        }
        const state = states.get(node);
        // clearState 同步移除状态和活动引用；存活引用始终拥有当前状态。
        callback(node, state!);
    }
}

export function hasActiveTranslations(): boolean {
    return activeNodeRefs.size > 0;
}

export function trackActiveNode(node: HTMLElement): WeakRef<HTMLElement> {
    const existing = activeRefsByNode.get(node);
    if (existing) return existing;
    const ref = new WeakRef(node);
    activeRefsByNode.set(node, ref);
    activeNodeRefs.add(ref);
    return ref;
}

export function clearOwnershipIndex(owner: HTMLElement): void {
    const indexedNodes = indexedNodesByOwner.get(owner);
    if (!indexedNodes) return;
    const ownerRef = activeRefsByNode.get(owner);

    indexedNodes.forEach((indexedNode) => {
        const owners = ownersByIndexedNode.get(indexedNode);
        // 稳定的 WeakRef 就是索引键；清理一个段落不应遍历同一祖先的全部段落。
        // 失效引用由索引读取入口清理，不把全文恢复退化成 O(段落数²)。
        if (ownerRef) owners?.delete(ownerRef);
        if (owners?.size === 0) ownersByIndexedNode.delete(indexedNode);
    });
    indexedNodesByOwner.delete(owner);
}

export function refreshOwnershipIndex(owner: HTMLElement, state: TranslationState): void {
    // 重建节点集合，但复用仍有效的反向索引桶；每类产物直接写入 Set。
    const indexedNodes = new Set<Node>();
    indexedNodes.add(owner);
    if (state.spinner) indexedNodes.add(state.spinner);
    if (state.bilingualContent) indexedNodes.add(state.bilingualContent);
    if (state.retryWrapper) indexedNodes.add(state.retryWrapper);
    state.singleTextSlotHosts?.forEach(({host}) => indexedNodes.add(host));
    state.layoutOverrideElements?.forEach((element) => indexedNodes.add(element));
    state.layoutWatchElements?.forEach((element) => indexedNodes.add(element));
    const previousIndexedNodes = indexedNodesByOwner.get(owner);
    const ownerRef = trackActiveNode(owner);
    previousIndexedNodes?.forEach((indexedNode) => {
        if (indexedNodes.has(indexedNode)) return;
        const owners = ownersByIndexedNode.get(indexedNode);
        owners?.delete(ownerRef);
        if (owners?.size === 0) ownersByIndexedNode.delete(indexedNode);
    });
    indexedNodesByOwner.set(owner, indexedNodes);

    indexedNodes.forEach((indexedNode) => {
        let owners = ownersByIndexedNode.get(indexedNode);
        if (!owners) {
            owners = new Set<WeakRef<HTMLElement>>();
            ownersByIndexedNode.set(indexedNode, owners);
        }
        // 保留原来 clear/re-add 的枚举顺序，同时避免单 owner 桶删除后重新分配。
        owners.delete(ownerRef);
        owners.add(ownerRef);
    });
}

export function getTranslationState(node: HTMLElement): TranslationState | undefined {
    return states.get(node);
}

/** 将文本槽候选映射回持有翻译状态的祖先；普通候选仍直接使用自身节点。 */
export function resolveTranslationStateNode(candidate: TranslationCandidate): HTMLElement | null {
    if (!candidate.nodes?.length) {
        // 纯文本或图标混排 flex/grid 的原候选仍以父元素为键；只认唯一已登记自有段，
        // 其余直属节点仅允许注释、空白或 svg/img 图标，避免宿主伪造标记误认领。
        let matchedSegment: HTMLElement | null = null;
        for (const child of Array.from(candidate.element.childNodes)) {
            if (child.nodeType === 8 || (child.nodeType === 3 && !child.nodeValue?.trim())) continue;
            if (child.nodeType !== 1) return candidate.element;
            const element = child as HTMLElement;
            const state = states.get(element);
            if (state?.syntheticSegment && state.syntheticHost === candidate.element &&
                state.kind === candidate.kind && state.scope === candidate.scope &&
                element.matches('.fluent-read-source-line[data-fr-translation-segment="true"]')) {
                if (matchedSegment) return candidate.element;
                matchedSegment = element;
                continue;
            }
            const tag = element.localName.toLowerCase();
            if ((tag !== 'svg' && tag !== 'img') || element.getAttribute('data-fr-translation-owned') === 'true') {
                return candidate.element;
            }
        }
        return matchedSegment ?? candidate.element;
    }
    let current = candidate.nodes[0]?.parentElement ?? null;
    while (current) {
        if (current.matches('[data-fr-translation-segment="true"]') && states.has(current)) return current;
        current = current.parentElement;
    }
    return null;
}

/** 仅交付成功的状态变更；清除时携带旧来源供延迟任务避让恢复操作，取消订阅后不再持有页面运行时。 */
export function subscribeTranslationStateChanges(listener: TranslationStateChangeListener): () => void {
    translationStateChangeListeners.add(listener);
    return () => { translationStateChangeListeners.delete(listener); };
}

export function notifyTranslationStateChange(
    node: HTMLElement,
    state: TranslationState | undefined,
    previousState?: TranslationState,
): void {
    for (const listener of translationStateChangeListeners) {
        try { listener(node, state, previousState); } catch { /* 展示订阅异常不能阻断恢复原文。 */ }
    }
}

export function stateOwnerForMutation(
    mutation: MutationRecord,
    fallbackOwners: Set<WeakRef<HTMLElement>>,
): HTMLElement | undefined {
    let current = mutation.target.nodeType === 1
        ? mutation.target as Element
        : mutation.target.parentElement;
    let depth = 0;
    while (current && depth < SOURCE_MUTATION_ANCESTOR_DEPTH_BUDGET) {
        depth += 1;
        if (states.has(current as HTMLElement)) return current as HTMLElement;
        if (current.parentElement) current = current.parentElement;
        else {
            const root = current.getRootNode?.();
            current = root && root.nodeType === 11 ? (root as ShadowRoot).host : null;
        }
    }
    if (!current) return;

    let closest: HTMLElement | undefined;
    fallbackOwners.forEach((ref) => {
        const owner = ref.deref();
        if (!owner || !states.has(owner)) {
            fallbackOwners.delete(ref);
            return;
        }
        if (owner !== mutation.target && !owner.contains(mutation.target)) return;
        if (!closest || closest.contains(owner)) closest = owner;
    });
    return closest;
}

/**
 * 查找宿主页移除节点所关联的翻译状态，包括被移除的翻译目标，以及所有者仍连接时
 * 被移除的加载指示器或双语 wrapper。只遍历移除子树并查询增量维护的所有权索引，
 * 从不扫描无关的活动翻译；runtime 会在通用工件过滤之前调用这里。
 */
export function getTranslationOwnersForRemovedNode(removed: Node): HTMLElement[] {
    if (!hasActiveTranslations()) return [];
    const owners = new Set<HTMLElement>();
    const stack: Node[] = [removed];

    while (stack.length > 0) {
        const current = stack.pop()!;
        getTranslationOwnersForIndexedNode(current).forEach((owner) => owners.add(owner));

        if (current.nodeType === 1) {
            const shadowRoot = (current as Element).shadowRoot;
            if (shadowRoot) stack.push(shadowRoot);
        }

        const children = current.childNodes;
        for (let index = children.length - 1; index >= 0; index -= 1) {
            const child = children.item(index);
            if (child) stack.push(child);
        }
    }

    return [...owners];
}

/** 只解析直接索引在该节点上的所有者，并延迟清理已失效的弱引用。 */
export function getTranslationOwnersForIndexedNode(indexedNode: Node): HTMLElement[] {
    const refs = ownersByIndexedNode.get(indexedNode);
    if (!refs) return [];
    const owners = new Set<HTMLElement>();
    refs.forEach((ref) => {
        const owner = ref.deref();
        if (!owner || !states.has(owner)) refs.delete(ref);
        else owners.add(owner);
    });
    if (refs.size === 0) ownersByIndexedNode.delete(indexedNode);
    return [...owners];
}

/** 沿组合树判断 node 是否位于 root 之内；ShadowRoot 内的节点经由宿主继续向上。 */
function isWithinComposedRoot(root: Node, node: Node): boolean {
    for (let current: Node | null = node; current; current = current.parentNode ?? (current as ShadowRoot).host ?? null) {
        if (current === root) return true;
    }
    return false;
}

/**
 * 列出组合树中位于 root 之内的全部译文所有者（翻译中、已翻译和失败态）。只遍历当前活动译文，
 * 不扫描 root 的整棵子树；仅译文槽和合成行内段不会出现在候选发现里，因此局部翻译以此盘点和恢复区域。
 */
export function getTranslationOwnersWithin(root: Node): HTMLElement[] {
    const owners: HTMLElement[] = [];
    forEachActiveNode((node) => {
        if (isWithinComposedRoot(root, node)) owners.push(node);
    });
    return owners;
}

/**
 * closed ShadowRoot 会把点击/悬停命中重定向到仅译文 slot host。借助已有所有权索引
 * 恢复一个仅供 runtime 识别当前状态的候选；恢复原文后仍由 core 重新解析真实候选。
 */
export function getOwnedTranslationCandidateAtPoint(
    root: Document,
    x: number,
    y: number,
): TranslationCandidate | null {
    if (typeof root.elementsFromPoint !== "function") return null;
    for (const element of root.elementsFromPoint(x, y)) {
        const owner = getTranslationOwnersForIndexedNode(element)
            .find((candidate) => candidate === element || candidate.contains(element));
        const state = owner ? states.get(owner) : undefined;
        if (!owner || !state) continue;
        return {
            element: owner,
            kind: state.kind,
            reason: "existing-translation-at-point",
            ...(state.scope ? {scope: state.scope} : {}),
            ...(state.syntheticSegment && state.sourceTextNodes?.length
                ? {nodes: state.sourceTextNodes} : {}),
            ...(state.allowTopLevelApplicationShell ? {allowTopLevelApplicationShell: true} : {}),
            ...(state.applicationShellPolicyId ? {applicationShellPolicyId: state.applicationShellPolicyId} : {}),
        };
    }
    return null;
}
