/**
 * @file src/features/full-page-translation/content/attributeMutationBatch.ts
 * 文件职责：协调一个 MutationObserver 检查点中的有状态 owner 属性复验，合并 class/style 排时及非直属 owner 的预算复验。
 * 主要内容：对同一检查点中已验证稳定的普通 owner 合并无关属性复验，保留特殊 owner、工件及资格属性的即时检查；按既有影响根枚举 owner，特殊 owner 和非布局属性仍即时检查硬边界，全属性观察下对已通过范围与来源复验的无关属性保留普通已译 owner 避免反复重建；状态或骨架写入使局部根快照失效，合并边界检查意图，并在排时前复验会话、连接和 state 身份。
 * 模块边界：只维护当前回调的临时读数和排时意图；非直属复验通过会话端口排队，每片重新提供资格、来源、恢复和骨架读写端口，写入返回值要求调度器重新认证先前读数；不发现候选、不读取配置、不创建持久状态，也不调用 provider。
 */
import {coreMutationAttributes} from './mutationObservation';
import type {TranslationState} from './state';

export interface AttributeMutationBatchPorts {
    resolveTargets(root: Element): HTMLElement[];
    readState(target: HTMLElement): TranslationState | undefined;
    restoreOutsideScope(target: HTMLElement): boolean;
    sourceIsCurrent(target: HTMLElement, state: TranslationState): boolean;
    isArtifact(node: Node): boolean;
    refreshSkeleton(target: HTMLElement, state: TranslationState): boolean;
    restart(target: HTMLElement): void;
    rescan(root: Element): void;
    schedule(target: HTMLElement, checkBoundary: boolean): void;
    /** 支持分片的宿主可合并非直属 owner；未提供时保持同步端口契约。 */
    deferNonlocal?(targets: Iterable<HTMLElement>): void;
    isActive(): boolean;
    hasTargetsOnlyAdapter: boolean;
}

/** 这两个属性表示扩展工件的身份，被宿主修改后必须重建。 */
const OWNERSHIP_ATTRIBUTES = new Set(['data-fr-translation-owned', 'data-fr-translation-segment']);

/** 原位译文沿用宿主的提示、链接目的地和关系；这些属性如改变文字保护仍会使来源槽失效。 */
const inlineMetadata = new Set(['title', 'href', 'rel']);

/** 合成段同时持有原始元素和扩展工件。仅原始子树里的原生属性可以随宿主原位更新。 */
function retainsInlineMetadata(owner: HTMLElement, state: TranslationState, element: Element): boolean {
    return state.mode === 'single' && state.syntheticSegment && state.syntheticHost === owner.parentElement &&
        element !== owner && element.closest('[data-fr-translation-owned="true"],[data-fr-translation-segment="true"]') === owner &&
        Boolean(state.syntheticSourceNodes?.some(node => node.contains(element)));
}

/** 非直属影响只复验最新资格与来源；每片由调用方提供新读数，不能持有旧 observer 快照。 */
export function createNonlocalAttributeRevalidation(ports: Pick<AttributeMutationBatchPorts,
    'readState' | 'restoreOutsideScope' | 'sourceIsCurrent' | 'refreshSkeleton' | 'restart'>): (target: HTMLElement) => boolean {
    return target => {
        if (!target.isConnected) return false;
        if (ports.restoreOutsideScope(target)) return true;
        const state = ports.readState(target);
        if (!state || state.syntheticSegment || ports.sourceIsCurrent(target, state)) return false;
        if (!ports.refreshSkeleton(target, state)) ports.restart(target);
        return true;
    };
}

/** 每次 observer 回调新建一批；invalidate 必须与该回调的 DOM/状态写入同步调用。 */
export function createAttributeMutationBatch(ports: AttributeMutationBatchPorts) {
    let roots = new WeakMap<Element, {site: boolean; immediate: HTMLElement[]}>();
    let stableRoots = new WeakMap<Element, {element: Element; site: boolean; immediate: HTMLElement[]}>();
    let revision = 0;
    const deferred = new Map<HTMLElement, {state: TranslationState; checkBoundary: boolean}>();
    const nonlocal = new Set<HTMLElement>();
    return {
        invalidate(): void {
            roots = new WeakMap();
            stableRoots = new WeakMap();
            revision += 1;
        },
        process(root: Element, element: Element, mutationTarget: Node, attribute: string | null, site: boolean): void {
            const layout = attribute === 'class' || attribute === 'style';
            const hostAttribute = attribute !== null && !OWNERSHIP_ATTRIBUTES.has(attribute) && !ports.isArtifact(mutationTarget);
            // 同一检查点内 DOM 已是最终态，普通 owner 的来源/范围证据可以复用。
            // 合并同一影响根的宿主属性；合成段和扩展工件仍逐条验证。
            const stableAttribute = site && hostAttribute && !coreMutationAttributes.includes(attribute);
            // 其他属性可能已同步恢复或重建状态，不能跨越这些写入复用稳定 owner。
            if (!stableAttribute) stableRoots = new WeakMap();
            const stableRoot = stableAttribute ? stableRoots.get(root) : undefined;
            const cached = layout ? roots.get(root) : stableRoot;
            let targets = cached?.site === site ? cached.immediate : ports.resolveTargets(root);
            const startedRevision = revision;
            const immediate: HTMLElement[] = [];
            // 同一个广域根只枚举一次。下一条记录落在不同元素时只补查它直属的 owner。
            const changedElement = stableRoot !== undefined && stableRoot.element !== element;
            const direct = site && !layout && (targets.length > 0 || changedElement)
                ? new Set(ports.resolveTargets(element)) : null;
            if (changedElement && direct?.size) targets = [...new Set([...targets, ...direct])];
            if (targets.length > 0) {
                for (const target of targets) {
                    const state = ports.readState(target);
                    // 关系选择器或门户属性可扩展到整页；只有被直接改动的 owner 需要即时门禁。
                    // 普通间接 owner 按当前 DOM 合并进会话预算队列，避免一次菜单事件同步遍历全文。
                    if (site && !layout && direct && !direct.has(target) && state &&
                        !state.syntheticSegment && state.allowTopLevelApplicationShell !== true &&
                        !ports.isArtifact(mutationTarget) && ports.deferNonlocal) {
                        nonlocal.add(target);
                        continue;
                    }
                    const deferBoundary = layout && Boolean(state && !state.syntheticSegment &&
                        state.allowTopLevelApplicationShell !== true);
                    if (layout && site && !deferBoundary) immediate.push(target);
                    if ((site || hostAttribute && !layout) && !deferBoundary && ports.restoreOutsideScope(target)) {
                        ports.rescan(element);
                        continue;
                    }
                    if (layout) {
                        if (!state) continue;
                        const previous = deferred.get(target);
                        deferred.set(target, {state, checkBoundary:
                            (previous?.state === state && previous.checkBoundary) || (site && deferBoundary)});
                    } else {
                        if (stableAttribute && (!state || state.syntheticSegment || !ports.sourceIsCurrent(target, state))) {
                            immediate.push(target);
                        }
                        const current = ports.readState(target);
                        // 属性变化只要求复验。范围、本代来源和真实文本槽仍有效时，
                        // 原位保留译文；双语来源骨架发生变化时优先重放已有译文。
                        const retained = current && !site && attribute !== null && inlineMetadata.has(attribute) &&
                            retainsInlineMetadata(target, current, element);
                        if (current && (hostAttribute || retained)) {
                            const preserveOwner = retained || !current.syntheticSegment ||
                                Boolean(direct && !direct.has(target) && !ports.hasTargetsOnlyAdapter);
                            if (ports.sourceIsCurrent(target, current)) {
                                if (preserveOwner) continue;
                            } else if (ports.refreshSkeleton(target, current)) continue;
                        }
                        ports.restart(target);
                    }
                }
            } else if (cached?.site !== site) {
                // 缓存中的空列表表示延迟 owner 已合并，不能因此扩大原有扫描边界。
                ports.rescan(element);
            }
            if (layout && startedRevision === revision) roots.set(root, {site, immediate});
            if (stableAttribute && startedRevision === revision) stableRoots.set(root, {element, site, immediate});
            if (site) ports.rescan(root);
        },
        flush(): void {
            if (ports.isActive()) {
                if (nonlocal.size) ports.deferNonlocal!(nonlocal);
                for (const [target, pending] of deferred) {
                    if (target.isConnected && ports.readState(target) === pending.state) {
                        ports.schedule(target, pending.checkBoundary);
                    }
                }
            }
            deferred.clear();
            nonlocal.clear();
        },
    };
}
