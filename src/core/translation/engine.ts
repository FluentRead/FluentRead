/**
 * @file src/core/translation/engine.ts
 *
 * 文件职责：实现 DOM 节点到 TranslationCandidate 的核心解析引擎，协调安全守卫、站点适配器、布局边界和文本有效性；为显式非原子行内容器保留直属正文与独立子段落的一致发现和悬浮边界，并支持内联容器显式换行拆分与通用层旧式双 br 多段正文拆分。
 * 主要内容：按正文/全部节点范围协调候选，统一发现、悬浮与请求取词的精确禁译覆盖；定义 TranslationCandidateCore、候选优选与键值函数，结合 engineAncestry 与 engineDiscovery 复用祖先守卫缓存、处理帧预算增量后序发现与坐标命中解析。可核对的公开符号包括 TranslationCoreInspection、TranslationDiscoveryStep、getTranslationCandidateKey、selectPreferredTranslationCandidate、TranslationCandidateCore。
 * 模块边界：本文件属于可独立测试的 core 候选领域；内置站点提供的应用外壳正文入口仍须经过显式目标、局部保护与去重检查，不改变通用发现守卫；可以读取传入 DOM 以计算结果，坐标命中栈与祖先守卫只在单次同步解析中复用，不跨手势缓存；不访问配置存储、不调用 provider、不注册页面监听器，也不负责译文渲染或 feature 生命周期。
 */

import {
    composedAncestors,
    createSynchronousDomReadCache,
    evaluateElementHardGuard,
    evaluateHardGuard,
    getActiveDomReadCache,
    getComposedParent,
    isDocumentSurface,
    isTopLevelApplicationShell,
    isTranslationTooltip,
    maxComposedAncestorDepth,
    safeMatches,
    setActiveDomReadCache,
    type SynchronousDomReadCache,
    withSynchronousDomReadCache,
} from './dom';
import type {HardGuardResult, TranslationTextProtectionOptions} from './dom';
import {
    classifyGenericCandidate,
    collectDoubleBrParagraphBarriers,
    findTranslationControlOwner,
    getDirectInlineRuns,
    getAllScopeCandidateKind,
    hasStructuralAncestor,
    isIncludedSidebarRegion,
    isBlockBoundary,
    isSemanticHeadingElement,
    isStructuralContainer,
    type StructuralRegionOptions,
    isTranslationControlElement,
} from './layout';
import {
    createTranslationTextProtectionCache,
    hasMeaningfulTranslationTextInNodes,
    isTranslationTextElementProtected,
} from './text';
import type {TranslationTextProtectionCache} from './text';
import type {
    AdapterContext,
    AdapterDecision,
    TranslationCandidate,
    TranslationCoreOptions,
    TranslationSiteAdapter,
    TranslationScope,
} from './types';
import {findAdapterPrunedAncestor} from './internal';
import {resolveVisualTranslationRange} from './visual';
import {
    type AdapterDecisionResult,
    type AdapterPrunedAncestor,
    asHTMLElement,
    createResolutionEvaluationContext,
    currentURL,
    getCombinedExcludedSelector,
    type InlineRunResolution,
    isElementNode,
    isExtensionElementForResolution,
    isStructuralContainerForResolution,
    primeResolutionAncestry,
    type ResolutionEvaluationContext,
} from './engineAncestry';
import {
    createDiscoveryFrame,
    type DiscoveryFrame,
    resolveCandidateAtPoint,
    resolveDiscoveryRoots,
} from './engineDiscovery';
import {normalizeExcludedTags} from '@/src/core/config/pageTranslation';

const maxHoverBarrierDiscoverySteps = 256;
const splitOnBrNestedContainerSelector = 'blockquote, p, ul, ol, table';
const PASS_ADAPTER_DECISION: AdapterDecisionResult = {decision: {kind: 'pass'}};

function shouldProbeSplitOnBrChild(child: Element): boolean {
    return isBlockBoundary(child) ||
        safeMatches(child, splitOnBrNestedContainerSelector) ||
        child.querySelector(splitOnBrNestedContainerSelector) !== null;
}

export interface TranslationCoreInspection {
    candidate: TranslationCandidate | null;
}

export interface TranslationDiscoveryStep {
    element: Element;
    phase: 'enter' | 'exit';
    candidate?: TranslationCandidate;
}

export function getTranslationCandidateKey(candidate: TranslationCandidate): Node {
    return candidate.nodes?.find((node) => node.nodeType === 1 || node.nodeType === 3) ?? candidate.element;
}

/** 当候选共享同一 DOM key 时，适配器的精确决策优先于通用候选。 */
export function selectPreferredTranslationCandidate(
    existing: TranslationCandidate | undefined,
    incoming: TranslationCandidate,
): TranslationCandidate {
    if (!existing) return incoming;
    if (existing.adapterId && !incoming.adapterId) return existing;
    if (incoming.adapterId && !existing.adapterId) return incoming;
    return existing;
}

export interface PinnedCoreReadCacheHandle {
    run<T>(callback: () => T): T;
    invalidate(): void;
    release(): void;
}

/** 仅在无 DOM 写入的同步只读批次中复用的祖先守卫、样式与声明式 miss 缓存。 */
interface SynchronousReadOnlyEpoch {
    adapterContext: AdapterContext;
    defaultInspectionContext: ResolutionEvaluationContext;
    domReadCache: SynchronousDomReadCache;
}

/** 候选发现门面；翻译调度与渲染仍留在 runtime 端口。 */
export class TranslationCandidateCore {
    readonly url: URL;
    readonly scope: TranslationScope;
    /** 正文范围下是否把侧边栏与导航当作可翻译内容。 */
    readonly includeSidebarRegions: boolean;
    /** 用户显式跳过翻译的 HTML 标签或 CSS 选择器列表。 */
    readonly excludedSelectors: readonly string[];
    readonly adapters: readonly TranslationSiteAdapter[];
    private readonly context: AdapterContext;
    private readonly hasForceTranslateAdapters: boolean;
    private readonly hasExcludedSelectors: boolean;
    private readonly defaultTextProtectionOptions: TranslationTextProtectionOptions | undefined;
    private readonly cachedStructuralRegionOptions: StructuralRegionOptions | undefined;
    private readOnlyEpoch: SynchronousReadOnlyEpoch | null = null;
    private readonly discoveredCandidateChildBarriers = new WeakMap<Element, ReadonlySet<Element>>();

    constructor(options: TranslationCoreOptions = {}) {
        this.url = options.url ?? currentURL();
        this.scope = options.scope ?? 'content';
        this.includeSidebarRegions = options.includeSidebarRegions === true;
        this.excludedSelectors = normalizeExcludedTags(options.excludedSelectors);
        // 全部节点默认绕过站点正文边界，仅保留显式适用于全部范围的规则（如模型名称）。
        // 脚本、表单输入、代码、隐藏区域等保护仍由统一 DOM 硬守卫负责。
        this.adapters = (options.adapters ?? [])
            .filter(adapter => this.scope !== 'all' || adapter.allScopes === true)
            .map((adapter, index) => ({adapter, index}))
            .filter(({adapter}) => {
                try {
                    return adapter.matches(this.url);
                } catch {
                    return false;
                }
            })
            .sort((left, right) =>
                (right.adapter.priority ?? 0) - (left.adapter.priority ?? 0) || left.index - right.index)
            .map(({adapter}) => adapter);
        this.context = {url: this.url};
        this.hasForceTranslateAdapters = this.adapters.some(adapter => adapter.forceTranslate?.length);
        this.hasExcludedSelectors = this.excludedSelectors.length > 0;
        this.defaultTextProtectionOptions = this.hasForceTranslateAdapters || this.hasExcludedSelectors
            ? {
                ...(this.hasForceTranslateAdapters ? {allowNoTranslate: this.allowNoTranslate} : {}),
                ...(this.hasExcludedSelectors ? {isExcludedElement: this.matchesExcludedSelector} : {}),
            }
            : undefined;
        this.cachedStructuralRegionOptions = this.includeSidebarRegions ? {includeSidebarRegions: true} : undefined;
    }

    /** 候选发现、请求取词及状态复验使用同一份禁译覆盖与排除标签；无规则时保持原参数。 */
    textOptions(options?: TranslationTextProtectionOptions): TranslationTextProtectionOptions | undefined {
        if (!this.defaultTextProtectionOptions) return options;
        if (!options) return this.defaultTextProtectionOptions;
        return {
            ...options,
            ...this.defaultTextProtectionOptions,
        };
    }

    private allowNoTranslate = (element: Element): boolean => this.adapters.some(adapter =>
        adapter.forceTranslate?.some(selector => safeMatches(element, selector)) === true);

    private matchesExcludedSelector = (element: Element): boolean => {
        if (this.excludedSelectors.length === 0 || isDocumentSurface(element)) return false;
        const combined = getCombinedExcludedSelector(element, this.excludedSelectors);
        return combined ? safeMatches(element, combined) : false;
    };

    private newContext(options?: TranslationTextProtectionOptions): ResolutionEvaluationContext {
        return createResolutionEvaluationContext(this.textOptions(options));
    }

    private structuralRegionOptions(): StructuralRegionOptions | undefined {
        return this.cachedStructuralRegionOptions;
    }

    /**
     * 判断元素本身或其祖先是否属于正文范围下保持原文的页面框架（header/footer/nav/aside）。
     * 全文翻译据此跳过框架；用户显式点选框架区域时，调用方可据此改用全部节点范围。
     */
    isWithinStructuralRegion(element: Element): boolean {
        if (this.scope !== 'content') return false;
        const options = this.structuralRegionOptions();
        return isStructuralContainer(element, options) || hasStructuralAncestor(element, options);
    }

    private candidateResolutionMetadata(
        evaluationContext?: ResolutionEvaluationContext,
    ): Pick<TranslationCandidate, 'allowTopLevelApplicationShell' | 'scope'> {
        return {
            ...(this.scope === 'all' ? {scope: this.scope} : {}),
            ...(evaluationContext?.topLevelApplicationShellBypassed === true
                ? {allowTopLevelApplicationShell: true}
                : {}),
        };
    }

    private adapterDecision(
        element: Element,
        evaluationContext?: ResolutionEvaluationContext,
    ): AdapterDecisionResult {
        const cached = evaluationContext?.adapterDecisions.get(element);
        if (cached) return cached;

        for (const adapter of this.adapters) {
            try {
                const decision = adapter.decide(element, this.adapterContextForResolution(evaluationContext));
                if (decision.kind !== 'pass') {
                    const result = {decision, adapterId: adapter.id};
                    evaluationContext?.adapterDecisions.set(element, result);
                    return result;
                }
            } catch {
                // 过期的第三方适配器不能中断通用候选发现。
            }
        }
        const result: AdapterDecisionResult = {decision: {kind: 'pass'}};
        evaluationContext?.adapterDecisions.set(element, result);
        return result;
    }

    /**
     * 站点可以选择只翻译自己明确声明的 target。该策略只收紧通用回退，
     * 不会阻止适配器返回的 force-target，因此全文与悬浮仍共享同一白名单。
     */
    private allowsGenericCandidates(): boolean {
        return !this.adapters.some((adapter) => adapter.genericCandidatePolicy === 'targets-only');
    }

    /** 创建同步只读代次对象；供单次缓存与跨时间片固定缓存复用。 */
    private createReadOnlyEpoch(): SynchronousReadOnlyEpoch {
        const adapterContext: AdapterContext = {url: this.url, closestSelectorMisses: new WeakMap()};
        const defaultInspectionContext = this.newContext();
        defaultInspectionContext.adapterContext = adapterContext;
        const domReadCache = createSynchronousDomReadCache(true);
        return {adapterContext, defaultInspectionContext, domReadCache};
    }

    /**
     * 创建可跨多个同步只读时间片复用的缓存句柄；每次同步执行由 run() 激活并在退出时还原，
     * 宿主 mutation 或自有 DOM 写入前必须调用 invalidate()，扫描结束后调用 release() 释放引用。
     */
    createPinnedReadCache(): PinnedCoreReadCacheHandle {
        let pinnedEpoch: SynchronousReadOnlyEpoch | null = null;
        return {
            run: <T>(callback: () => T): T => {
                const previous = this.readOnlyEpoch;
                const previousDomCache = getActiveDomReadCache();
                pinnedEpoch ??= this.createReadOnlyEpoch();
                this.readOnlyEpoch = pinnedEpoch;
                setActiveDomReadCache(pinnedEpoch.domReadCache);
                try {
                    return callback();
                } finally {
                    this.readOnlyEpoch = previous;
                    setActiveDomReadCache(previousDomCache);
                }
            },
            invalidate: () => {
                pinnedEpoch = null;
            },
            release: () => {
                pinnedEpoch = null;
            },
        };
    }

    /** 仅在无 DOM 写入的同步只读阶段复用祖先守卫、样式、文本保护与声明式 miss；写入前须调用 invalidate，退出作用域自动释放。 */
    withSynchronousReadCache<T>(callback: (invalidate: () => void) => T): T {
        const inherited = this.readOnlyEpoch !== null;
        const previous = this.readOnlyEpoch;
        const previousDomCache = getActiveDomReadCache();
        const reset = () => {
            const epoch = this.createReadOnlyEpoch();
            this.readOnlyEpoch = epoch;
            setActiveDomReadCache(epoch.domReadCache);
        };
        if (!inherited) reset();
        try {
            return callback(reset);
        } finally {
            if (!inherited) {
                this.readOnlyEpoch = previous;
                setActiveDomReadCache(previousDomCache);
            }
        }
    }

    /** 仅在活动同步只读批次内返回默认保护参数的共享文本保护缓存。 */
    getSynchronousTextProtectionCache(): TranslationTextProtectionCache | undefined {
        return this.readOnlyEpoch?.defaultInspectionContext.textProtectionCache;
    }

    private currentAdapterContext(): AdapterContext {
        return this.readOnlyEpoch?.adapterContext ?? this.context;
    }

    private adapterContextForResolution(evaluationContext?: ResolutionEvaluationContext): AdapterContext {
        return evaluationContext?.adapterContext ?? this.currentAdapterContext();
    }

    shouldStayOriginal = (element: Element): boolean => this.shouldStayOriginalWithContext(element, this.currentAdapterContext());

    private shouldStayOriginalWithContext(element: Element, context: AdapterContext): boolean {
        if (this.matchesExcludedSelector(element)) return true;
        return this.adapters.some((adapter) => {
            try {
                return adapter.shouldStayOriginal?.(element, context) === true;
            } catch {
                return false;
            }
        });
    }

    /** 双语快照省略宿主元数据；原文保护仍由 shouldStayOriginal 独立负责。 */
    shouldOmitFromTranslation = (element: Element): boolean => this.adapters.some((adapter) => {
        try {
            return adapter.shouldOmitFromTranslation?.(element, this.currentAdapterContext()) === true;
        } catch {
            return false;
        }
    });

    shouldIgnoreMutation = (element: Element): boolean => this.adapters.some((adapter) => {
        try {
            return adapter.shouldIgnoreMutation?.(element, this.currentAdapterContext()) === true;
        } catch {
            return false;
        }
    });

    private hasAdapterPrunedAncestor(
        element: Element,
        evaluationContext?: ResolutionEvaluationContext,
    ): AdapterPrunedAncestor | null {
        if (evaluationContext?.adapterPrunedAncestors.has(element)) {
            return evaluationContext.adapterPrunedAncestors.get(element) ?? null;
        }

        const {result, inspected} = findAdapterPrunedAncestor(
            composedAncestors(element),
            maxComposedAncestorDepth,
            (ancestor) => this.adapterDecision(ancestor, evaluationContext),
        );
        if (result) {
            evaluationContext?.adapterPrunedAncestors.set(element, result);
            return result;
        }
        inspected.forEach((ancestor) => evaluationContext?.adapterPrunedAncestors.set(ancestor, null));
        return null;
    }

    private hardGuard(
        element: Element,
        evaluationContext: ResolutionEvaluationContext,
    ): HardGuardResult {
        primeResolutionAncestry(element, evaluationContext, this.scope, this.structuralRegionOptions());
        // primeResolutionAncestry 的正常、缓存命中与超深路径都会为命中元素写入结果。
        return evaluationContext.hardGuards.get(element)!;
    }

    private hasStructuralAncestorForResolution(
        element: Element,
        evaluationContext: ResolutionEvaluationContext,
    ): boolean {
        primeResolutionAncestry(element, evaluationContext, this.scope, this.structuralRegionOptions());
        // 调用者已通过硬守卫；prime 已完整写入当前节点的结构祖先结果。
        return evaluationContext.structuralAncestors.get(element) === true;
    }

    inspect(element: Element, textProtectionOptions?: TranslationTextProtectionOptions): TranslationCoreInspection {
        const epoch = this.readOnlyEpoch;
        if (!textProtectionOptions && epoch) {
            return this.inspectWithTextProtectionCache(
                element,
                epoch.defaultInspectionContext.textProtectionCache,
                epoch.defaultInspectionContext,
            );
        }
        const evaluationContext = this.newContext(textProtectionOptions);
        // 只在此同步只读 inspect 或外层同步只读批次生效；不同步跨让出或 DOM 写入复用。
        evaluationContext.adapterContext = epoch?.adapterContext ?? {...this.context, closestSelectorMisses: new WeakMap()};
        return this.inspectWithTextProtectionCache(
            element,
            evaluationContext.textProtectionCache,
            evaluationContext,
        );
    }

    private inspectWithTextProtectionCache(
        element: Element,
        textProtectionCache: TranslationTextProtectionCache,
        evaluationContext: ResolutionEvaluationContext,
    ): TranslationCoreInspection {
        const adapterContext = this.adapterContextForResolution(evaluationContext);
        const shouldStayOriginal = evaluationContext?.adapterContext
            ? (item: Element) => this.shouldStayOriginalWithContext(item, adapterContext)
            : this.shouldStayOriginal;
        const hardGuard = this.hardGuard(element, evaluationContext);
        if (hardGuard.prune) return {candidate: null};

        if (this.hasAdapterPrunedAncestor(element, evaluationContext)) return {candidate: null};

        const {decision, adapterId} = this.adapterDecision(element, evaluationContext);
        if (decision.kind === 'skip-self') return {candidate: null};
        if (decision.kind === 'force-target') {
            const target = asHTMLElement(decision.target ?? element);
            if (!target || !hasMeaningfulTranslationTextInNodes(
                [target],
                shouldStayOriginal,
                textProtectionCache,
                evaluationContext.textProtectionOptions,
            ) ||
                this.hardGuard(target, evaluationContext).prune) {
                return {candidate: null};
            }
            return {
                candidate: {
                    element: target,
                    kind: decision.candidateKind ?? (findTranslationControlOwner(target, evaluationContext.textProtectionOptions) ? 'control' : 'content'),
                    reason: decision.reason,
                    adapterId,
                    ...this.candidateResolutionMetadata(evaluationContext),
                },
            };
        }

        if (!this.allowsGenericCandidates()) return {candidate: null};

        if (this.scope === 'content' && evaluationContext &&
            this.hasStructuralAncestorForResolution(element, evaluationContext) &&
            !isSemanticHeadingElement(element)) {
            return {candidate: null};
        }
        const classification = classifyGenericCandidate(
            element,
            shouldStayOriginal,
            evaluationContext !== undefined,
            textProtectionCache,
            evaluationContext.textProtectionOptions,
            this.scope,
            this.structuralRegionOptions(),
        );
        if (!classification) return {candidate: null};
        return {
            candidate: {
                element: element as HTMLElement,
                kind: classification.kind,
                reason: classification.reason,
                ...this.candidateResolutionMetadata(evaluationContext),
            },
        };
    }

    /** 显式站点换行规则与普通内联 run 共用边界和预算，宿主 br 始终留在原位。 */
    private splitForcedCandidate(
        candidate: TranslationCandidate,
        decision: AdapterDecision,
        textProtectionCache: TranslationTextProtectionCache,
        evaluationContext?: ResolutionEvaluationContext,
        childBarriers?: ReadonlySet<Element>,
    ): TranslationCandidate[] {
        if (decision.kind !== 'force-target' || !decision.splitOnBr) return [candidate];
        // 未出现显式换行且未发现子候选时仍使用完整段落；超宽节点由下层预算拒绝物化。
        if (!childBarriers?.size && candidate.element.childNodes.length <= 2048 &&
            !Array.from(candidate.element.children).some((child) => child.localName === 'br')) return [candidate];
        // 老式站点可能把按 <br> 分段的正文直接放在 inline <font>/<span> 内；
        // force-target 已通过硬守卫与站点规则核准，允许该容器按直接子级 br 拆分。
        const runs = getDirectInlineRuns(
            candidate.element, this.shouldStayOriginal, true,
            (child) => child.localName === 'br' || isTranslationControlElement(child) ||
                childBarriers?.has(child) === true,
            textProtectionCache, evaluationContext?.textProtectionOptions ?? this.textOptions(), this.scope,
            true, this.structuralRegionOptions(),
        );
        return runs.map((nodes) => ({...candidate, nodes, sourceLine: true}));
    }

    private genericDoubleBrBarriers(
        element: Element,
        textProtectionCache: TranslationTextProtectionCache,
        evaluationContext?: ResolutionEvaluationContext,
    ): ReadonlySet<Element> | null {
        if (!this.allowsGenericCandidates()) return null;
        return collectDoubleBrParagraphBarriers(
            element,
            this.shouldStayOriginal,
            textProtectionCache,
            evaluationContext?.textProtectionOptions ?? this.textOptions(),
        );
    }

    private inlineRunCandidates(
        element: Element,
        skipStructuralAncestorCheck: boolean,
        textProtectionCache: TranslationTextProtectionCache,
        explicitContainer: boolean,
        candidateChildBarriers?: ReadonlySet<Element>,
        evaluationContext?: ResolutionEvaluationContext,
        doubleBrBarriers?: ReadonlySet<Element> | null,
    ): TranslationCandidate[] {
        if (!this.allowsGenericCandidates() && !explicitContainer) return [];
        const candidates: TranslationCandidate[] = [];
        const atomicTargetCache = new WeakMap<Element, boolean>();
        const protectionOptions = evaluationContext?.textProtectionOptions ?? this.textOptions();
        const isAtomicAdapterTarget = (candidate: Element): boolean => {
            const cached = atomicTargetCache.get(candidate);
            if (cached !== undefined) return cached;
            const decision = this.adapterDecision(candidate, evaluationContext).decision;
            const target = decision.kind === 'force-target' ? decision.target ?? candidate : null;
            const result = decision.kind === 'force-target' && decision.atomic !== false && target === candidate;
            atomicTargetCache.set(candidate, result);
            return result;
        };
        const isDirectRunBarrier = (candidate: Element): boolean =>
            doubleBrBarriers?.has(candidate) === true ||
            candidateChildBarriers?.has(candidate) === true ||
            isAtomicAdapterTarget(candidate) || isTranslationControlElement(candidate, protectionOptions) ||
            (this.scope === 'all' && isTranslationTextElementProtected(
                candidate, this.shouldStayOriginal, textProtectionCache, protectionOptions,
            ));
        // 直接 run 已使用同一屏障函数分段并通过文本检查；此处没有 DOM 写入或让出，
        // 沿用这份同步结果，避免对同一批节点重复分段和取词。
        for (const nodes of getDirectInlineRuns(
            element,
            this.shouldStayOriginal,
            skipStructuralAncestorCheck,
            isDirectRunBarrier,
            textProtectionCache,
            protectionOptions,
            this.scope,
            explicitContainer || Boolean(doubleBrBarriers),
            this.structuralRegionOptions(),
        )) {
            candidates.push({
                element: element as HTMLElement,
                nodes,
                ...(doubleBrBarriers ? {sourceLine: true} : {}),
                kind: doubleBrBarriers
                    ? (this.scope === 'all' && (isStructuralContainer(element) || hasStructuralAncestor(element)) ? 'control' : 'content')
                    : this.scope === 'all' ? getAllScopeCandidateKind(element)
                        : findTranslationControlOwner(element, protectionOptions) ? 'control' : 'content',
                reason: 'generic-inline-run',
                ...this.candidateResolutionMetadata(evaluationContext),
            });
        }
        return candidates;
    }

    private genericCandidateForDiscovery(
        element: Element,
        insideStructural: boolean,
        textProtectionCache: TranslationTextProtectionCache,
    ): TranslationCandidate | null {
        if (!this.allowsGenericCandidates()) return null;
        if (this.scope === 'content' && insideStructural && !isSemanticHeadingElement(element)) return null;
        const classification = classifyGenericCandidate(
            element,
            this.shouldStayOriginal,
            true,
            textProtectionCache,
            this.textOptions(),
            this.scope,
            this.structuralRegionOptions(),
        );
        if (!classification) return null;
        return {
            element: element as HTMLElement,
            kind: classification.kind,
            reason: classification.reason,
            ...this.candidateResolutionMetadata(),
        };
    }

    private resolveInlineRun(
        element: Element,
        start: Node,
        evaluationContext: ResolutionEvaluationContext,
    ): InlineRunResolution | null {
        // 内联分段必须存在元素屏障；没有元素子节点时 getDirectInlineRuns 必定为空。
        // 全部范围的 html/body 是独立例外：只有直接 Text 时也需要产出内联 run。
        // 这里只省略分段探测，后续 inspect 仍完整核对保护、原文有效性与候选归属。
        if (element.children.length === 0 && !isDocumentSurface(element)) return null;
        const decision = this.adapterDecision(element, evaluationContext).decision;
        const explicitContainer = decision.kind === 'force-target' && decision.atomic === false &&
            (decision.target ?? element) === element;
        if (this.scope === 'content' && (isDocumentSurface(element) || (!explicitContainer && (
            isStructuralContainerForResolution(element, evaluationContext, this.scope, this.structuralRegionOptions()) ||
            this.hasStructuralAncestorForResolution(element, evaluationContext))))) {
            return null;
        }
        const doubleBrBarriers = explicitContainer
            ? null
            : this.genericDoubleBrBarriers(element, evaluationContext.textProtectionCache, evaluationContext);
        if (this.scope === 'content' && !explicitContainer && !doubleBrBarriers && !isBlockBoundary(element)) {
            return null;
        }
        // 优先探测全文后序发现记录的所有权屏障，再在统一严格预算内复核每个内联子节点；
        // 即使页面实时变更，也能保持两种发现结果一致，而不会在指针处理中无限遍历子树。
        let summary = evaluationContext.inlineRuns.get(element);
        if (!summary) {
            const childBarriers = this.withSynchronousReadCache(() => this.probeHoverCandidateChildBarriers(
                element,
                this.discoveredCandidateChildBarriers.get(element),
                explicitContainer,
            ));
            const candidates = this.inlineRunCandidates(
                element, true, evaluationContext.textProtectionCache, explicitContainer, childBarriers, evaluationContext, doubleBrBarriers,
            );
            summary = {
                candidates,
                blocksWholeCandidate: childBarriers.size > 0 || (Boolean(doubleBrBarriers) && candidates.length > 0),
            };
            evaluationContext.inlineRuns.set(element, summary);
        }
        const {candidates, blocksWholeCandidate} = summary;
        if (candidates.length === 0) return {candidate: null, blocksWholeCandidate};
        let direct: Node | null = start;
        while (direct && direct !== element && direct.parentNode !== element) direct = direct.parentNode;
        const candidate = !direct || direct === element
            ? candidates[0]!
            : candidates.find((candidate) => candidate.nodes!.includes(direct as ChildNode)) ?? null;
        return {candidate, blocksWholeCandidate};
    }

    private probeHoverCandidateChildBarriers(
        element: Element,
        discoveredBarriers?: ReadonlySet<Element>,
        includeBlockChildren = false,
        shouldProbeChild?: (child: Element) => boolean,
    ): ReadonlySet<Element> {
        const barriers = new Set<Element>();
        let remainingSteps = maxHoverBarrierDiscoverySteps;
        const children = Array.from(element.children);
        // 先复核既有屏障，因为只有它们的过期所有权会让悬浮结果偏离对脏子树的全新发现；
        // 未知子节点仍与它们共享同一总预算。
        const orderedChildren = discoveredBarriers
            ? [
                ...children.filter((child) => discoveredBarriers.has(child)),
                ...children.filter((child) => !discoveredBarriers.has(child)),
            ]
            : children;

        for (const child of orderedChildren) {
            // 通用候选已由 layout.ts 拒绝可读块子节点；显式非原子容器还需复核这些
            // 子树是否拥有候选，否则 force-target 的回退路径仍可能吞掉整组段落。
            if (!includeBlockChildren && isBlockBoundary(child)) continue;
            if (shouldProbeChild && !shouldProbeChild(child)) continue;
            if (remainingSteps <= 0) {
                // 有界悬浮探测耗尽预算时，绝不能仅因此移动尚未检查的子树。既有屏障也要
                // 保守保留；只有后续能重新验证实时子树时，才不再盲目信任旧结果。
                barriers.add(child);
                continue;
            }

            let ownsCandidate = false;
            let exhausted = false;
            // 子树屏障探测只查子树；脏根的显式正文提升属于外部增量入口。
            // 保留既有控件提升，但不能为每个普通 inline 成员重新遍历整个正文。
            for (const step of this.walkDiscoverySteps(child, false)) {
                remainingSteps -= 1;
                // discoverSteps 会把脏子树提升到所属控件边界重扫，因此步骤里也会出现兄弟节点
                // 甚至父级自身的候选。只有落在该子节点内部的候选才代表它自己拥有翻译目标；
                // 否则父级内联 run 会被自己的成员当成屏障切掉，导致发现与悬浮解析结果不一致。
                if (step.candidate && (step.candidate.element === child ||
                    child.contains(step.candidate.element))) {
                    ownsCandidate = true;
                    break;
                }
                if (remainingSteps <= 0) {
                    exhausted = true;
                    break;
                }
            }
            if (ownsCandidate || exhausted) barriers.add(child);
        }
        return barriers;
    }

    resolve(start: Node | null | undefined): TranslationCandidate | null {
        return this.resolveWithContext(start);
    }

    /** 仅在同一同步只读阶段复用；写 DOM 或让出任务后必须重新创建。 */
    createSynchronousResolver(): (start: Node | null | undefined) => TranslationCandidate | null {
        const context = this.newContext();
        const domReadCache = createSynchronousDomReadCache();
        const shellAncestry = new WeakMap<Element, boolean>();
        return start => {
            if (this.scope === 'all') {
                return withSynchronousDomReadCache(domReadCache, () => this.resolveWithContext(start, context));
            }
            // 站点适配器可以把命中重定向到另一棵子树，仍使用每次命中的独立权限上下文。
            if (this.adapters.length > 0) return this.resolveWithContext(start);
            let current: Element | null = start?.nodeType === 3
                ? (start as Text).parentElement : isElementNode(start) ? start : null;
            const chain: Element[] = [];
            while (current && !shellAncestry.has(current) && chain.length < maxComposedAncestorDepth) {
                chain.push(current);
                if (isTopLevelApplicationShell(current)) break;
                current = getComposedParent(current);
            }
            // 应用外壳上显式命中与命中其正文拥有不同 protectedElement；超深链也独立保守解析。
            const isolated = current !== null && (shellAncestry.get(current) ?? true);
            for (const element of chain) shellAncestry.set(element, isolated);
            // 无外壳的通用正文不可能用到 allowTopLevelApplicationShell，故可共享普通保护结果。
            return isolated
                ? this.resolveWithContext(start)
                : withSynchronousDomReadCache(domReadCache, () => this.resolveWithContext(start, context));
        };
    }

    private resolveWithContext(
        start: Node | null | undefined,
        sharedContext?: ResolutionEvaluationContext,
    ): TranslationCandidate | null {
        const activeCache = getActiveDomReadCache();
        if (!activeCache) {
            return withSynchronousDomReadCache(createSynchronousDomReadCache(), () =>
                this.resolveWithContext(start, sharedContext));
        }
        if (!start) return null;
        const hit = start;
        let current: Element | null = start.nodeType === 3
            ? (start as Text).parentElement
            : isElementNode(start) ? start : null;
        if (!current) return null;
        const evaluationContext = sharedContext ?? this.newContext(this.scope === 'content' ? {
            allowTopLevelApplicationShell: true,
            protectedElement: current,
        } : undefined);
        const textProtectionCache = evaluationContext.textProtectionCache;

        while (current && (this.scope === 'all' || !isDocumentSurface(current))) {
            if (current.matches('[data-fr-translation-segment="true"]')) {
                return {
                    element: current as HTMLElement,
                    kind: this.scope === 'all'
                        ? getAllScopeCandidateKind(getComposedParent(current) ?? current)
                        : findTranslationControlOwner(current, evaluationContext.textProtectionOptions) ? 'control' : 'content',
                    reason: 'owned-inline-run',
                    ...this.candidateResolutionMetadata(evaluationContext),
                };
            }
            // 命中扩展的双语 wrapper 时，继续映射回宿主页源节点。
            if (current.matches('.fluent-read-bilingual-content')) {
                current = current.parentElement;
                continue;
            }
            if (isExtensionElementForResolution(current, evaluationContext)) {
                current = getComposedParent(current);
                continue;
            }
            // 继承硬守卫适用于每个可能的祖先候选；遇到极深树时立即停止，避免反复上溯。
            const guard = this.hardGuard(current, evaluationContext);
            const guardReason = guard.reason;
            if (guardReason === 'ancestor-depth-limit' || guardReason === 'foreign-translation' || guardReason === 'excluded-tag') return null;
            // 外壳本身不是显式目标；避免在缺少更细粒度块边界的 SPA 中把整个应用根
            // 当作候选，同时允许继续向其上方寻找正常的页面结构。
            if (isTopLevelApplicationShell(current) &&
                current !== evaluationContext.textProtectionOptions?.protectedElement) {
                current = getComposedParent(current);
                continue;
            }
            // 全文发现会在遍历子节点前裁剪适配器拥有的受控子树；悬浮解析也必须先应用
            // 相同的继承裁剪，再尝试通用内联 run。否则命中 GitHub Quick Search 等区域时，
            // 可能解析出本应被 discover() 排除的对话框祖先。
            if (this.hasAdapterPrunedAncestor(current, evaluationContext)) return null;
            // 当前元素已经由继承硬守卫拒绝，内联屏障与子树探测不可能产生候选。
            // 仍向上寻找合法宿主，并保留上面的适配器裁剪边界。
            if (guard.prune) {
                current = getComposedParent(current);
                continue;
            }
            const ownDecision = this.adapterDecision(current, evaluationContext).decision;
            if (ownDecision.kind === 'force-target' && ownDecision.atomic !== false) {
                const exact = this.inspectWithTextProtectionCache(
                    current,
                    textProtectionCache,
                    evaluationContext,
                ).candidate;
                if (exact) {
                    const childBarriers = ownDecision.splitOnBr &&
                        (ownDecision.target ?? current) === current &&
                        exact.element.querySelector(splitOnBrNestedContainerSelector)
                        ? this.probeHoverCandidateChildBarriers(
                            exact.element,
                            this.discoveredCandidateChildBarriers.get(exact.element),
                            true,
                            shouldProbeSplitOnBrChild,
                        )
                        : undefined;
                    const candidates = this.splitForcedCandidate(
                        exact,
                        ownDecision,
                        textProtectionCache,
                        evaluationContext,
                        childBarriers,
                    );
                    if (!ownDecision.splitOnBr) return exact;
                    if (hit === exact.element) return candidates[0] ?? null;
                    return candidates.find((candidate) => !candidate.nodes || candidate.nodes.some((node) =>
                        node === hit || node.contains(hit))) ?? null;
                }
            }
            // 混合直接内容必须解析为全文遍历产出的同一个 run；这样原子适配目标旁的普通文本
            // 也不会回退成整个父容器。
            const inlineRun = this.resolveInlineRun(current, hit, evaluationContext);
            if (inlineRun?.candidate) return inlineRun.candidate;
            // “命中独立后代的包裹层”不同于“没有内联段落”。后者可以尝试普通块，
            // 前者若继续 inspect，会绕过已有屏障，把间接包裹的列表再次合成整段。
            if (inlineRun?.blocksWholeCandidate) return null;
            const inspection = this.inspectWithTextProtectionCache(
                current,
                textProtectionCache,
                evaluationContext,
            );
            if (inspection.candidate) return inspection.candidate;
            if (isStructuralContainerForResolution(current, evaluationContext, this.scope, this.structuralRegionOptions())) return null;
            current = getComposedParent(current);
        }
        return null;
    }

    /** 只复验自动发现的站点授权；不读取译文 owner 的来源槽，也不改变手动 resolve 的权限。 */
    isApplicationShellPolicyCurrent(element: Element, policyId: string): boolean {
        if (!element.isConnected || !policyId) return false;
        const adapter = this.adapters.find(item => item.id === policyId && item.discoverApplicationShellTargets);
        if (!adapter?.discoverApplicationShellTargets) return false;
        try {
            for (const target of adapter.discoverApplicationShellTargets(element, this.context)) {
                if (target !== element) continue;
                const {decision, adapterId} = this.adapterDecision(element);
                return adapterId === adapter.id && decision.kind === 'force-target' &&
                    (decision.target ?? element) === element && !this.isWithinStructuralRegion(element);
            }
        } catch {
            // 站点结构或策略失效时撤销自动授权，不回退成手动外壳权限。
        }
        return false;
    }

    /**
     * 增量后序发现：每访问一个元素都会产出一步，包括被拒绝或裁剪的元素，
     * 使全文调用方可以执行帧预算而不改变候选语义。
     */
    *discoverSteps(root: Node): Generator<TranslationDiscoveryStep> {
        const supplementalAdapters = this.adapters.filter(adapter => adapter.discoverApplicationShellTargets);
        if (!supplementalAdapters.length) {
            yield* this.walkDiscoverySteps(root, true);
            return;
        }
        const seen = new Set<Node>();
        for (const step of this.walkDiscoverySteps(root, true)) {
            if (step.candidate) seen.add(getTranslationCandidateKey(step.candidate));
            yield step;
        }
        for (const adapter of supplementalAdapters) {
            for (const element of adapter.discoverApplicationShellTargets!(root, this.context)) {
                const {decision, adapterId} = this.adapterDecision(element);
                // 权限仅用于该站点明确允许的正文，不让通用回退或其他规则借用外壳例外。
                const inspected = adapterId === adapter.id && decision.kind === 'force-target' &&
                    (decision.target ?? element) === element && !this.isWithinStructuralRegion(element)
                    ? this.inspect(element, {allowTopLevelApplicationShell: true, protectedElement: element}).candidate
                    : null;
                const candidate = inspected ? {...inspected, applicationShellPolicyId: adapter.id} : null;
                const key = candidate && getTranslationCandidateKey(candidate);
                yield {element, phase: 'exit', ...(candidate && key && !seen.has(key) ? {candidate} : {})};
                if (key) seen.add(key);
            }
        }
    }

    private enterDiscoveryFrame(
        frame: DiscoveryFrame,
        textProtectionCache: TranslationTextProtectionCache,
        initialAdapter: AdapterDecisionResult | undefined,
    ): void {
        const run = () => {
            const textOptions = this.textOptions();
            const hardGuard = frame.checkAncestors
                ? evaluateHardGuard(frame.element, textOptions)
                : evaluateElementHardGuard(frame.element, textOptions);
            // 硬守卫已剪枝的节点（script/svg/code/隐藏/notranslate）无需执行站点选择器或文本保护预热。
            const ownAdapter = hardGuard.prune
                ? (initialAdapter ?? PASS_ADAPTER_DECISION)
                : (initialAdapter ?? this.adapterDecision(frame.element));
            frame.ownAdapter = ownAdapter;
            frame.shadowRoot = frame.element.shadowRoot;
            frame.pruned = hardGuard.prune || ownAdapter.decision.kind === 'prune-subtree';
            frame.phase = frame.pruned ? 'exit' : 'children';
            if (frame.pruned) return;

            isTranslationTextElementProtected(
                frame.element,
                this.shouldStayOriginal,
                textProtectionCache,
                textOptions,
            );

            if (ownAdapter.decision.kind === 'force-target') {
                const target = asHTMLElement(ownAdapter.decision.target ?? frame.element);
                if (this.readOnlyEpoch !== null && !frame.checkAncestors && target === frame.element) {
                    // 同步只读批次内无 DOM 写入，且非根节点的祖先已在 DFS 进入子层前通过硬守卫和
                    // 站点裁剪；本节点刚通过自有硬守卫，直接核对可读文本即可，避免重复上溯整条祖先链。
                    if (target && hasMeaningfulTranslationTextInNodes(
                        [target],
                        this.shouldStayOriginal,
                        textProtectionCache,
                        this.textOptions(),
                    )) {
                        frame.forcedCandidate = {
                            element: target,
                            kind: ownAdapter.decision.candidateKind ?? (findTranslationControlOwner(target) ? 'control' : 'content'),
                            reason: ownAdapter.decision.reason,
                            adapterId: ownAdapter.adapterId,
                            ...this.candidateResolutionMetadata(),
                        };
                    }
                } else {
                    // 本段检查在 enter 的 yield 之前完成；不把缓存放入 frame，
                    // 后续节点仍读取让出后可能变化的宿主属性和站点决策。
                    const forceContext = this.readOnlyEpoch?.defaultInspectionContext ?? this.newContext();
                    if (!this.readOnlyEpoch) {
                        forceContext.adapterContext = {...this.context, closestSelectorMisses: new WeakMap()};
                    }
                    forceContext.adapterDecisions.set(frame.element, ownAdapter);
                    frame.forcedCandidate = this.inspectWithTextProtectionCache(
                        frame.element,
                        textProtectionCache,
                        forceContext,
                    ).candidate ?? undefined;
                }
                frame.forcedAtomic = ownAdapter.decision.atomic !== false;
                // splitOnBr 原子目标仅在包含独立正文容器时继续下探，避免所有换行规则都扩大遍历范围。
                if (frame.forcedCandidate && frame.forcedAtomic &&
                    !(ownAdapter.decision.splitOnBr && target === frame.element &&
                        frame.element.querySelector(splitOnBrNestedContainerSelector))) {
                    frame.phase = 'exit';
                }
            }
        };
        if (getActiveDomReadCache()) run();
        else withSynchronousDomReadCache(createSynchronousDomReadCache(), run);
    }

    private computeDiscoveryExitCandidates(
        frame: DiscoveryFrame,
        textProtectionCache: TranslationTextProtectionCache,
    ): TranslationCandidate[] {
        const run = (): TranslationCandidate[] => {
            const decision = frame.ownAdapter!.decision;
            const explicitContainer = decision.kind === 'force-target' && decision.atomic === false &&
                (decision.target ?? frame.element) === frame.element;
            if (frame.forcedCandidate) {
                return frame.forcedAtomic === false && frame.descendantHasCandidate
                    ? this.inlineRunCandidates(
                        frame.element,
                        true,
                        textProtectionCache,
                        explicitContainer,
                        frame.candidateChildBarriers,
                    )
                    : this.splitForcedCandidate(
                        frame.forcedCandidate,
                        decision,
                        textProtectionCache,
                        undefined,
                        frame.candidateChildBarriers,
                    );
            }
            if (decision.kind === 'skip-self' || decision.kind === 'prune-subtree' || frame.pruned) {
                return [];
            }
            if (frame.descendantHasCandidate) {
                return frame.insideStructural
                    ? []
                    : this.inlineRunCandidates(
                        frame.element,
                        true,
                        textProtectionCache,
                        explicitContainer,
                        frame.candidateChildBarriers,
                        undefined,
                        this.genericDoubleBrBarriers(frame.element, textProtectionCache),
                    );
            }
            const doubleBrBarriers = frame.insideStructural
                ? null
                : this.genericDoubleBrBarriers(frame.element, textProtectionCache);
            if (doubleBrBarriers) {
                return this.inlineRunCandidates(
                    frame.element,
                    true,
                    textProtectionCache,
                    explicitContainer,
                    frame.candidateChildBarriers,
                    undefined,
                    doubleBrBarriers,
                );
            }
            const candidate = this.genericCandidateForDiscovery(
                frame.element,
                frame.insideStructural,
                textProtectionCache,
            );
            return candidate ? [candidate] : this.scope === 'all'
                ? this.inlineRunCandidates(
                    frame.element, true, textProtectionCache, explicitContainer, frame.candidateChildBarriers,
                )
                : [];
        };
        return getActiveDomReadCache() ? run() : withSynchronousDomReadCache(createSynchronousDomReadCache(), run);
    }

    private pushNextDiscoveryChild(
        frame: DiscoveryFrame,
        stack: DiscoveryFrame[],
        lightChildSnapshots?: WeakMap<DiscoveryFrame, HTMLCollection>,
    ): boolean {
        let lightChildren: HTMLCollection;
        if (lightChildSnapshots) {
            let cached = lightChildSnapshots.get(frame);
            if (!cached) {
                cached = frame.element.children;
                lightChildSnapshots.set(frame, cached);
            }
            lightChildren = cached;
        } else {
            lightChildren = frame.element.children;
        }
        const child = lightChildren.item(frame.lightIndex);
        if (child) {
            frame.lightIndex += 1;
            const insideStructural = this.scope === 'content' &&
                !isIncludedSidebarRegion(child, this.structuralRegionOptions()) &&
                (frame.insideStructural || isStructuralContainer(frame.element, this.structuralRegionOptions()));
            stack.push(createDiscoveryFrame(child, false, insideStructural));
            return true;
        }

        const shadowChild = frame.shadowRoot?.children.item(frame.shadowIndex) ?? null;
        if (shadowChild) {
            frame.shadowIndex += 1;
            const insideStructural = this.scope === 'content' &&
                !isIncludedSidebarRegion(shadowChild, this.structuralRegionOptions()) &&
                (frame.insideStructural || isStructuralContainer(frame.element, this.structuralRegionOptions()));
            stack.push(createDiscoveryFrame(shadowChild, false, insideStructural));
            return true;
        }
        return false;
    }

    private *walkDiscoverySteps(root: Node, promoteExplicitOwner: boolean): Generator<TranslationDiscoveryStep> {
        const visited = new Set<Element>();
        let fallbackTextProtectionCache: TranslationTextProtectionCache | undefined;
        let cachedEpoch = this.readOnlyEpoch;
        let lightChildSnapshots = cachedEpoch ? new WeakMap<DiscoveryFrame, HTMLCollection>() : undefined;
        const syncEpoch = () => {
            if (this.readOnlyEpoch !== cachedEpoch) {
                cachedEpoch = this.readOnlyEpoch;
                lightChildSnapshots = cachedEpoch ? new WeakMap<DiscoveryFrame, HTMLCollection>() : undefined;
                fallbackTextProtectionCache = undefined;
            }
        };
        const currentTextProtectionCache = (): TranslationTextProtectionCache => {
            syncEpoch();
            if (this.readOnlyEpoch) return this.readOnlyEpoch.defaultInspectionContext.textProtectionCache;
            fallbackTextProtectionCache ??= createTranslationTextProtectionCache();
            return fallbackTextProtectionCache;
        };
        const {roots, initialAdapter: resolvedInitialAdapter} = resolveDiscoveryRoots(
            root,
            promoteExplicitOwner,
            currentTextProtectionCache(),
            {
                scope: this.scope,
                hasAdapters: this.adapters.length > 0,
                textOptions: () => this.textOptions(),
                shouldStayOriginal: this.shouldStayOriginal,
                adapterDecision: (element) => this.adapterDecision(element),
                hasAdapterPrunedAncestor: (element) => this.hasAdapterPrunedAncestor(element),
            },
        );
        let initialAdapter = resolvedInitialAdapter;
        for (const rootElement of roots) {
            const stack: DiscoveryFrame[] = [createDiscoveryFrame(
                rootElement,
                true,
                this.scope === 'content' && hasStructuralAncestor(rootElement, this.structuralRegionOptions()),
            )];

            while (stack.length > 0) {
                const frame = stack[stack.length - 1]!;

                if (frame.phase === 'enter') {
                    if (visited.has(frame.element)) {
                        stack.pop();
                        continue;
                    }
                    visited.add(frame.element);
                    this.enterDiscoveryFrame(frame, currentTextProtectionCache(), initialAdapter);
                    initialAdapter = undefined;
                    yield {element: frame.element, phase: 'enter'};
                    continue;
                }

                if (frame.phase === 'children') {
                    syncEpoch();
                    if (this.pushNextDiscoveryChild(frame, stack, lightChildSnapshots)) continue;
                    frame.phase = 'exit';
                }

                if (!frame.exitCandidates) {
                    frame.exitCandidates = this.computeDiscoveryExitCandidates(frame, currentTextProtectionCache());
                    this.discoveredCandidateChildBarriers.set(frame.element, frame.candidateChildBarriers);
                }

                const candidate = frame.exitCandidates[frame.exitIndex];
                frame.exitIndex += 1;
                if (frame.exitIndex >= frame.exitCandidates.length) {
                    const hasCandidate = frame.descendantHasCandidate || frame.exitCandidates.length > 0;
                    stack.pop();
                    const parent = stack[stack.length - 1];
                    if (parent && hasCandidate && !isTranslationTooltip(frame.element)) {
                        parent.descendantHasCandidate = true;
                        // 后序发现中，一旦直接子树已经拥有候选，祖先的合成内联 run
                        // 就不能再把该子树移动到第二个候选中。
                        if (frame.element.parentElement === parent.element) {
                            parent.candidateChildBarriers.add(frame.element);
                        }
                    }
                }
                yield candidate
                    ? {element: frame.element, phase: 'exit', candidate}
                    : {element: frame.element, phase: 'exit'};
            }
        }
    }

    discover(root: Node): TranslationCandidate[] {
        return this.withSynchronousReadCache(() => {
            const unique = new Map<Node, TranslationCandidate>();
            for (const {candidate} of this.discoverSteps(root)) {
                if (!candidate) continue;
                const key = getTranslationCandidateKey(candidate);
                const existing = unique.get(key);
                unique.set(key, selectPreferredTranslationCandidate(existing, candidate));
            }
            return [...unique.values()];
        });
    }

    resolveAtPoint(root: Document | ShadowRoot, x: number, y: number): TranslationCandidate | null {
        return this.withSynchronousReadCache(() => resolveCandidateAtPoint(
            root,
            x,
            y,
            this.textOptions(),
            this.createSynchronousResolver(),
            (candidate, currentRoot, pointX, pointY) => this.refineHoverCandidate(candidate, currentRoot, pointX, pointY),
        ));
    }

    private refineHoverCandidate(
        candidate: TranslationCandidate,
        root: Document | ShadowRoot,
        x: number,
        y: number,
    ): TranslationCandidate {
        const visual = resolveVisualTranslationRange(candidate, root, x, y, this.shouldStayOriginal, this.textOptions());
        return visual ? {
            ...candidate,
            visualRange: visual.range,
            visualSourceText: visual.sourceText,
            reason: 'visual-text-chunk',
        } : candidate;
    }
}
