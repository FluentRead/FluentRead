/**
 * @file src/features/full-page-translation/content/mutationObservation.ts
 * 文件职责：为全文翻译组合 DOM 观察选项，并计算突发变化的扫描边界、安全节点目标和本片就绪扫描根。
 * 主要内容：按既有 matches/tagName/style 契约识别元素，保留 ShadowRoot 的宿主观察目标并按宿主连接性释放失效根；保留通用保护、话题标签 rel、按钮标签及资格、产物完整性属性，合并网站依赖；复杂选择器取消属性过滤，识别同值无操作变更并校验合成段身份标记，按断言批量判定增删节点，按检查点去重同节点同属性的变化，按树包含关系合并扫描根，并以会话队列分片复验结构变化涉及的 owner。
 * 模块边界：仅生成选项、读取传入节点的树关系并按注入时钟消费根队列，不创建观察器，仅消费注入的时钟与调度端口、不读取全局 DOM、配置或页面会话；标记核验只接收最小状态，不反向依赖翻译状态实现。
 */
import {getSiteAdapterAttributeFilter, getSiteAdapterHasScopeAnchors} from '@/src/core/site-adaptation/compiler';
import type {TranslationSiteAdapter} from '@/src/core/translation/types';

export function isElementNode(node: Node | null | undefined): node is Element {
    return Boolean(node && node.nodeType === 1 && typeof (node as Element).matches === "function");
}
export function asHTMLElement(node: unknown): HTMLElement | null {
    if (!node || typeof node !== "object" || (node as Node).nodeType !== 1) return null;
    const element = node as HTMLElement;
    return typeof element.tagName === "string" && typeof element.style === "object" ? element : null;
}

export function mutationTargetElement(node: Node): Element | null {
    if (isElementNode(node)) return node;
    if (node.nodeType === 11) {
        const host = (node as ShadowRoot).host;
        if (isElementNode(host)) return host;
    }
    return node.parentElement;
}

/** ShadowRoot 的观察生命周期跟随宿主；普通 Fragment 不作为活页面的发现入口。 */
export function isConnectedMutationRoot(node: Node): boolean {
    return node.nodeType === 11 && 'host' in node
        ? (node as ShadowRoot).host.isConnected
        : node.isConnected;
}

interface MutationRescanRoots {
    dirtyRoots: Set<Node>;
    broadRescanRoots: WeakSet<Node>;
    broadRescanCooldowns: WeakMap<Node, number>;
}

/**
 * 一个时间片只检查初始排队根一次，冷却根轮转到末尾，断连根直接释放。
 * 根选择也使用八毫秒预算；推进过发现后可能同步出现新根，因此下一片先复查，
 * 只有纯冷却检查片才按最早到期时刻等待。调用方负责真正的扫描和计时器。
 */
export function createMutationRescanSelector(
    queue: MutationRescanRoots,
    now: () => number,
    discoveryInProgress: boolean,
) {
    const startedAt = now();
    let rootsToCheck = queue.dirtyRoots.size;
    let earliestRescan = Infinity;
    let discoveredInSlice = discoveryInProgress;
    const shouldYield = () => now() - startedAt >= 8;
    return {
        shouldYield,
        take(): Node | null {
            while (rootsToCheck > 0) {
                const root = queue.dirtyRoots.values().next().value as Node | undefined;
                if (!root) { rootsToCheck = 0; break; }
                queue.dirtyRoots.delete(root);
                rootsToCheck -= 1;
                if (isConnectedMutationRoot(root)) {
                    const notBefore = queue.broadRescanRoots.has(root)
                        ? queue.broadRescanCooldowns.get(root) ?? 0 : 0;
                    if (now() >= notBefore) {
                        discoveredInSlice = true;
                        return root;
                    }
                    queue.dirtyRoots.add(root);
                    earliestRescan = Math.min(earliestRescan, notBefore);
                }
                if (shouldYield()) break;
            }
            return null;
        },
        delay: () => !discoveredInSlice && rootsToCheck === 0 && earliestRescan !== Infinity
            ? Math.max(16, earliestRescan - now()) : 16,
    };
}

/** 同一 observer 检查点只能读取最终 DOM；自有写入过滤后再标记，不吞掉后续真实宿主变化。 */
export function createTranslationAttributeMutationFilter(): (element: Element, attribute: string) => boolean {
    const checked = new WeakMap<Element, Set<string>>();
    return (element, attribute) => {
        let attributes = checked.get(element);
        if (attributes?.has(attribute)) return false;
        if (!attributes) {
            attributes = new Set();
            checked.set(element, attributes);
        }
        attributes.add(attribute);
        return true;
    };
}

/** 核心候选和渲染器的属性依赖。站点额外观察的属性可以按影响根合并复验。 */
export const coreMutationAttributes = [
    'style', 'class', 'role', 'open', 'aria-modal', 'hidden', 'inert', 'contenteditable', 'aria-hidden', 'translate',
    'lang', 'dir', 'href', 'rel', 'title', 'value', 'placeholder', 'type', 'name', 'data-notranslate', 'data-fr-translation-owned',
];

export function createTranslationMutationObserverOptions(adapters: readonly TranslationSiteAdapter[]): MutationObserverInit {
    const attributeFilter = getSiteAdapterAttributeFilter(adapters, coreMutationAttributes);
    return {
        childList: true, subtree: true, characterData: true, characterDataOldValue: true,
        attributes: true, attributeOldValue: true,
        ...(attributeFilter === null ? {} : {attributeFilter}),
    };
}

export interface SiteMutationMetadata {
    readonly observerOptions: MutationObserverInit;
    readonly siteAttributes: ReturnType<typeof getSiteAdapterAttributeFilter>;
    readonly siteDependencySet: ReadonlySet<string> | null;
    readonly hasScopeAnchors: ReturnType<typeof getSiteAdapterHasScopeAnchors> | null;
    readonly siteChildListAdapters: readonly TranslationSiteAdapter[];
}

const siteMutationMetadataCache = new WeakMap<readonly TranslationSiteAdapter[], SiteMutationMetadata>();

/** 按不可变 adapters 数组引用缓存观察器选项与属性依赖集合，避免每次 MutationObserver 回调重复解析。 */
export function getCachedSiteMutationMetadata(adapters: readonly TranslationSiteAdapter[]): SiteMutationMetadata {
    const cached = siteMutationMetadataCache.get(adapters);
    if (cached) return cached;
    const siteAttributes = getSiteAdapterAttributeFilter(adapters);
    const siteDependencies = getSiteAdapterAttributeFilter(adapters, [], true);
    const metadata: SiteMutationMetadata = {
        observerOptions: createTranslationMutationObserverOptions(adapters),
        siteAttributes,
        siteDependencySet: siteDependencies ? new Set(siteDependencies) : null,
        hasScopeAnchors: siteAttributes === null ? getSiteAdapterHasScopeAnchors(adapters) : null,
        siteChildListAdapters: adapters.filter(adapter => adapter.childListRescanRoot),
    };
    siteMutationMetadataCache.set(adapters, metadata);
    return metadata;
}

export const DISCONNECTED_CANDIDATE_PRUNE_COOLDOWN_MS = 250;

/** 仅在刷新观察选项或断连根达到阈值（≥16 或 ≥25%）时才执行全量 disconnect/重观察，避免单个组件卸载触发 O(roots) 风暴。 */
export function shouldReconnectObservationRoots(removedCount: number, totalRoots: number, refreshOptions: boolean): boolean {
    return refreshOptions || removedCount >= 16 || (removedCount > 0 && removedCount * 4 >= totalRoots);
}

/** 首轮删除立即在 0ms 执行，250ms 冷却期内的后续删除合并为单次延迟剪枝。 */
export function computePruneScheduleDelayMs(lastRunAt: number | undefined, now: number): number {
    if (lastRunAt === undefined) return 0;
    return Math.max(0, DISCONNECTED_CANDIDATE_PRUNE_COOLDOWN_MS - (now - lastRunAt));
}

/**
 * 宿主重复赋相同属性或 Text 仍会投递记录；不应据此撤销译文或触发整页重扫。
 * 不跳过真实改变后的回写记录：其 oldValue 与最终值不同，仍会正常复验。
 */
export function isNoopMutationRecord(mutation: MutationRecord): boolean {
    if (mutation.oldValue === null) return false;
    return (mutation.type === 'characterData' && mutation.target.nodeValue === mutation.oldValue) ||
        (mutation.type === 'attributes' && mutation.attributeName !== null &&
            isElementNode(mutation.target) && mutation.target.getAttribute(mutation.attributeName) === mutation.oldValue);
}

/**
 * 全属性站点也会观察到本代合成段的身份标记。只承认真实 owner 的首次写入，
 * 并复验宿主与来源槽；普通页面节点伪造同名属性仍进入宿主 mutation 路径。
 * 来源校验由调用方延迟提供，避免为无关属性遍历正文。
 */
export function isOwnSyntheticSegmentMarkerMutation(
    mutation: MutationRecord,
    target: HTMLElement,
    state: {syntheticSegment: boolean; syntheticHost?: HTMLElement},
    sourceIsCurrent: () => boolean,
): boolean {
    return mutation.type === 'attributes' && mutation.attributeName === 'data-fr-translation-segment' &&
        mutation.target === target && mutation.oldValue === null && state.syntheticSegment &&
        state.syntheticHost === target.parentElement && target.getAttribute('data-fr-translation-segment') === 'true' &&
        sourceIsCurrent();
}

/**
 * 判断一次 childList 变更的增删节点是否全部满足断言，且至少有一个节点。
 * mutation 风暴下每条记录都会走到这里，因此不为两份 NodeList 构造中间数组。
 */
export function allMutationNodesMatch(
    mutation: MutationRecord,
    predicate: (node: Node) => boolean,
): boolean {
    let seen = 0;
    for (const list of [mutation.addedNodes, mutation.removedNodes]) {
        for (const node of list) {
            seen += 1;
            if (!predicate(node)) return false;
        }
    }
    return seen > 0;
}

/** 脏根合并以真实树包含关系为准，异常或缺失 contains 时不吞掉待扫描根。 */
export function mutationRootContains(ancestor: Node, descendant: Node): boolean {
    if (ancestor === descendant) return true;
    try { return typeof ancestor.contains === 'function' && ancestor.contains(descendant); }
    catch { return false; }
}

/** 突发变更只能扩展到所属 document 或 ShadowRoot，不能丢失另一棵树。 */
export function collapseMutationRescanRoot(node: Node): Node {
    const root = node.getRootNode();
    return root.nodeType === 9 ? (root as Document).documentElement : root;
}

/** 合并结构及属性变更的非局部复验；检查返回真表示发生写入，先前通过的目标按上限重新认证。 */
const MAX_SCOPE_RECHECK_PER_TARGET = 2;

export function createBudgetedScopeChecks<T>(ports: {
    active(): boolean; now(): number;
    withBatch(run: (check: (target: T) => boolean | void) => void): void;
    schedule(run: () => void, delay: number): number;
    clear(timer: number): void;
}) {
    const targets = new Set<T>();
    const checked = new Set<T>();
    const recheckCounts = new Map<T, number>();
    let timer: number | null = null, cancelled = false;
    /** 一片最多八毫秒；每片重新读取批次快照，真实检查不跨 DOM 写入复用。 */
    function flush(): void {
        timer = null;
        if (cancelled || !ports.active()) {targets.clear();checked.clear();recheckCounts.clear();return;}
        const started = ports.now();
        ports.withBatch(check => {
            for (const target of targets) {
                targets.delete(target);
                if (check(target)) {
                    // 恢复工件本身可能改变 :has 等关系边界；对每个目标限次重检以防交替返回真导致活锁。
                    for (const previous of checked) {
                        const used = recheckCounts.get(previous) ?? 0;
                        if (used >= MAX_SCOPE_RECHECK_PER_TARGET) continue;
                        recheckCounts.set(previous, used + 1);
                        targets.add(previous);
                    }
                    checked.clear();
                } else checked.add(target);
                if (ports.now() - started >= 8) break;
            }
        });
        if (targets.size) timer = ports.schedule(flush, 16);
        else {checked.clear();recheckCounts.clear();}
    }
    return {
        /** 同一会话按节点去重，首片立即检查，其余片允许输入与绘制继续执行。 */
        enqueue(values: Iterable<T>): void {
            if (cancelled || !ports.active()) return;
            for (const target of values) targets.add(target);
            if (timer === null) flush();
        },
        /** 会话停止时同步清理计时器和强引用，迟到回调不能重新启动。 */
        cancel(): void {
            cancelled = true;
            if (timer !== null) ports.clear(timer);
            timer = null;
            targets.clear();
            checked.clear();
            recheckCounts.clear();
        },
    };
}

/** 按会话隔离预算队列，销毁只影响当前会话，避免旧回调干扰新一轮翻译。 */
export function createScopeRevalidationRegistry<S extends object, T>(ports: (session: S) => Parameters<typeof createBudgetedScopeChecks<T>>[0]) {
    const queues = new WeakMap<S, ReturnType<typeof createBudgetedScopeChecks<T>>>();
    return {
        /** 按需为会话建立队列，后续结构变化复用同一取消域。 */
        enqueue(session: S, targets: Iterable<T>): void {
            let queue = queues.get(session);
            if (!queue) {queue = createBudgetedScopeChecks(ports(session));queues.set(session, queue);}
            queue.enqueue(targets);
        },
        /** 取消后移除会话映射，旧闭包仍持有已取消队列而不能继续执行。 */
        cancel(session: S): void {queues.get(session)?.cancel();queues.delete(session);},
    };
}
