import {translateBilingualFixture} from './helpers/translateBilingualFixture';
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {getEventListeners, setMaxListeners} from 'node:events';
import {parseHTML} from "linkedom";
import chinesePosts from './fixtures/chinese-language-posts.json';
import technicalPr906Posts from './fixtures/chinese-technical-pr-906.json';
import productionReleaseCases from './fixtures/target-language-releases.json';
import type {TranslationCandidate, TranslationSiteAdapter} from '@/src/core/translation/types';
import {TranslationCandidateCore} from '@/src/core/translation/engine';
import {compileSiteRulePack, composeSiteAdapters} from '@/src/core/site-adaptation/compiler';
import {builtinSiteRulePack} from '@/src/core/site-adaptation/catalog';
import {normalizeSiteAdaptationSettings} from '@/src/core/site-adaptation/schema';
import {collapseMutationRescanRoot, isConnectedMutationRoot, isOwnSyntheticSegmentMarkerMutation, mutationRootContains} from '@/src/features/full-page-translation/content/mutationObservation';
import {DEFAULT_EAGER_TRANSLATION_CHARACTERS} from '@/src/core/config/pageTranslation';
import {serializeTranslationSlots} from '@/src/core/translation/public';

const runtime = vi.hoisted(() => ({
    realCore: null as TranslationCandidateCore | null,
    realTextExtraction: false,
    realSourceSnapshots: false,
    adapters: [] as TranslationSiteAdapter[],
    candidateEligible: vi.fn<(element: Element) => boolean>(() => true),
    ignoreMutation: vi.fn<(element: Element) => boolean>(() => false),
    sourceReads: vi.fn<(element: HTMLElement) => void>(),
    candidates: [] as Array<{
        element: HTMLElement;
        kind: "content" | "control";
        reason: string;
        scope?: "content" | "all";
        nodes?: readonly Node[];
        adapterId?: string;
        visualRange?: TranslationCandidate['visualRange'];
        visualSourceText?: string;
    }>,
    pointCandidate: null as {
        element: HTMLElement;
        kind: "content" | "control";
        reason: string;
        scope?: "content" | "all";
        nodes?: readonly Node[];
        adapterId?: string;
        visualRange?: TranslationCandidate['visualRange'];
        visualSourceText?: string;
    } | null,
    pointCalls: [] as Array<[number, number, string]>,
    requests: vi.fn<(origins: readonly string[]) => Promise<string[]>>(async (origins) =>
        origins.map((origin) => `译:${origin}`),
    ),
    requestOptions: [] as Array<Record<string, unknown>>,
    requestContexts: [] as string[],
    renderOptions: [] as Array<Record<string, unknown>>,
    parsedSlots: null as string[] | null,
    nativeBatchEnabled: false,
    cancelQueue: vi.fn(),
    retryCallbacks: [] as Array<() => void>,
    showTranslationRetryWait: vi.fn(),
    config: {
        on: true,
        personalCorrectionsEnabled: false,
        service: "microsoft",
        hoverTranslationService: "",
        model: {microsoft: "microsoft-default", freeTranslation: "free-default"} as Record<string, string>,
        customModel: {} as Record<string, string>,
        modelThinking: {} as Record<string, Record<string, boolean>>,
        from: "en",
        to: "zh",
        pageSourceLanguageOnly: false,
        excludedLanguages: [] as string[],
        useCache: true,
        enableAIContext: false,
        enableAIMultiSegment: false,
        aiMultiSegmentMaxSegments: 8,
        aiMultiSegmentMaxCharacters: 2_000,
        nativeBatchTranslationEnabled: {} as Record<string, boolean>,
        display: 0,
        style: 0,
        longParagraphLineBreakEnabled: false,
        translationBeforeOriginal: false,
        fullPageTranslationMode: "viewport" as "viewport" | "all",
        translationScope: "content" as "content" | "all",
        // 这些用例验证纯视口门禁，关闭免滚动预翻译预算以隔离被测调度路径。
        eagerTranslationCharacters: 0,
        maxConcurrentTranslations: 3,
        uiLanguage: "zh-CN",
    },
    ensureTranslationTruncationLayout: vi.fn(() => true),
    // 同目标语言判断的替身：整段候选、文本槽和标题共用同一个 detect 入口。
    clearlyTargetLanguage: vi.fn<(value: string, targetLanguage: string, excluded?: readonly string[]) => boolean>(() => false),
    skipWithEvidence: vi.fn(async () => false),
}));

// 可选浏览器证据由预检边界套件验证；这里保留原有纯识别与请求/DOM契约。
vi.mock('@/src/services/translation/languagePreflight', () => ({shouldSkipTranslationWithEvidence: runtime.skipWithEvidence}));
vi.mock("@/src/features/full-page-translation/content/configCheck", () => ({checkConfig: () => true}));
vi.mock('@/src/features/full-page-translation/ui/modalProgressHint', () => ({syncModalTranslationHint: vi.fn()}));
vi.mock("@/src/core/config/catalog", async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/src/core/config/catalog')>();
    return {
        ...actual,
        services: {
            ...actual.services,
            google: "google",
            bilibili: "bilibili",
            microsoft: "microsoft",
            freeTranslation: "freeTranslation",
            chromeTranslator: "chromeTranslator",
            localTranslation: "localTranslation",
        },
        servicesType: {
            ...actual.servicesType,
            isUseAIContext: (service: string, model?: string) => service === 'ai' && model !== 'mt-only',
            isAI: (service: string) => service === 'ai',
            isMachine: (service: string) => ['google', 'microsoft', 'freeTranslation', 'bilibili', 'chromeTranslator', 'localTranslation', 'youdao', 'deepL', 'azureTranslator', 'googleCloudTranslation'].includes(service),
        },
        resolveConfiguredModel: (selected?: string, custom?: string) => selected === 'custom'
            ? custom || ''
            : selected || '',
    };
});
vi.mock("@/src/core/config/constants", () => ({
    styles: {singleTranslation: 0, bilingualTranslation: 1},
}));
vi.mock("@/src/services/config/store", () => ({
    config: runtime.config,
    requestConfigPatch: vi.fn(async (patch: Record<string, unknown>) => { Object.assign(runtime.config, patch); }),
}));
vi.mock("@/src/core/language/detect", async importOriginal => ({
    isTextInLanguage: (await importOriginal<typeof import('@/src/core/language/detect')>()).isTextInLanguage,
    detectlang: () => "",
    shouldSkipTranslationForTarget: (origin: string, target: string, excluded: readonly string[] = []) =>
        runtime.clearlyTargetLanguage(origin, target, excluded)
        || (excluded.includes('zh-Hant') && origin.includes('這個')) || (excluded.includes('ja') && origin.includes('これは')),
    classifyTranslationSkipReason: (origin: string, target: string, excluded: readonly string[] = []) => {
        if (runtime.clearlyTargetLanguage(origin, target, excluded)) return 'same-target';
        if ((excluded.includes('zh-Hant') && origin.includes('這個')) || (excluded.includes('ja') && origin.includes('これは'))) return 'excluded-language';
        return null;
    },
    // 段落级中文目标跳过由专属用例直接控制；默认保持既有请求契约。
    shouldSkipChineseTargetParagraph: () => false,
}));
vi.mock("@/src/services/translation/client", () => ({
    translateText: async (origin: string, _context: string, options: Record<string, unknown>) => {
        runtime.requestOptions.push(options);
        runtime.requestContexts.push(_context);
        return (await runtime.requests([origin]))[0];
    },
    translateTextBatch: (origins: readonly string[], _context: string, options: Record<string, unknown>) => {
        runtime.requestOptions.push(options);
        runtime.requestContexts.push(_context);
        return runtime.requests(origins);
    },
}));
// 既有视口调度用例隔离逐候选请求计账；原生合批场景在本文件显式启用并经过真实 runtime drain。
vi.mock('@/src/services/translation/capabilities', () => ({
    isTranslationServiceAvailable: () => true,
    supportsNativeTranslationBatch: (service: string) => runtime.nativeBatchEnabled
        && ['google', 'microsoft', 'deepL', 'azureTranslator', 'googleCloudTranslation'].includes(service),
    supportsOnDeviceTranslationBatch: (service: string) => service === 'chromeTranslator' || service === 'localTranslation',
    supportsTranslationBatch: (service: string) => ['google', 'microsoft', 'deepL', 'azureTranslator', 'googleCloudTranslation', 'freeTranslation', 'bilibili', 'chromeTranslator', 'localTranslation'].includes(service),
}));
vi.mock("@/src/services/translation/queue", () => ({
    createTranslationQueueSession: () => ({}),
    cancelTranslationQueueSession: runtime.cancelQueue,
}));
vi.mock('@/src/features/full-page-translation/ui/translationIndicators', () => ({
    insertLoadingSpinner: (node: HTMLElement) => {
        const spinner = node.ownerDocument.createElement("span");
        spinner.className = "fluent-read-loading";
        spinner.setAttribute("data-fr-translation-owned", "true");
        node.appendChild(spinner);
        return spinner;
    },
    insertFailedTip: (node: HTMLElement, _message: string, onRetry: () => void) => {
        runtime.retryCallbacks.push(onRetry);
        return node.ownerDocument.createElement("span");
    },
    showTranslationRetryWait: runtime.showTranslationRetryWait,
}));
// 标题走 <head> 的独立通路，与正文候选调度无关；本文件按请求顺序核对正文译文，
// 放行标题翻译会多出一次 translateText 调用并打乱这里的请求计账。
vi.mock("@/src/features/full-page-translation/content/titleTranslation", () => ({
    startFullPageTitleTranslation: () => undefined,
    stopFullPageTitleTranslation: () => undefined,
}));
vi.mock("@/src/features/full-page-translation/content/renderer", async (importOriginal) => ({
    ...await importOriginal<typeof import("@/src/features/full-page-translation/content/renderer")>(),
    appendSingleTranslationSlots: (
        node: HTMLElement,
        slots: readonly {node: Text; text: string}[],
        options: Record<string, unknown> = {},
    ) => slots.map((slot) => {
        const host = node.ownerDocument.createElement("span");
        host.className = "fluent-read-single-slot";
        host.setAttribute("data-fr-translation-owned", "true");
        host.setAttribute("translate", "no");
        host.setAttribute("aria-label", slot.text);
        host.lang = typeof options.targetLanguage === "string" ? options.targetLanguage : "";
        const shadow = host.attachShadow({mode: "open"});
        const translated = node.ownerDocument.createElement("span");
        translated.textContent = slot.text;
        shadow.appendChild(translated);
        slot.node.parentNode!.insertBefore(host, slot.node);
        host.appendChild(slot.node);
        return host;
    }),
    appendBilingualTranslation: (node: HTMLElement, text: string, options: Record<string, unknown> = {}) => {
        runtime.renderOptions.push(options);
        const wrapper = node.ownerDocument.createElement("span");
        wrapper.className = "fluent-read-bilingual-content";
        wrapper.setAttribute("data-fr-translation-owned", "true");
        wrapper.lang = typeof options.targetLanguage === 'string' ? options.targetLanguage : '';
        wrapper.textContent = text;
        if (options.translationBeforeOriginal) node.insertBefore(wrapper, node.firstChild);
        else node.appendChild(wrapper);
        return wrapper;
    },
    refreshBilingualTranslation: (
        _node: HTMLElement,
        wrapper: HTMLElement,
        text: string,
        options: Record<string, unknown> = {},
    ) => {
        runtime.renderOptions.push(options);
        wrapper.textContent = text;
        wrapper.lang = typeof options.targetLanguage === 'string' ? options.targetLanguage : '';
        return wrapper;
    },
}));
vi.mock("@/src/features/full-page-translation/content/layout", () => ({
    ensureTranslationTruncationLayout: runtime.ensureTranslationTruncationLayout,
    createTranslationTruncationLayoutBatch: () => runtime.ensureTranslationTruncationLayout,
}));
vi.mock("@/src/core/translation/public", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/src/core/translation/public")>();
    const protectedSelector = [
        "head", "script", "style", "noscript", "iframe", "input", "textarea", "select", "option",
        "math", "svg", "canvas", "audio", "video", "object", "template", "xmp", "pre", "code",
        "kbd", "samp", "var", "mjx-container", ".MathJax_Display", ".MathJax", ".MathJax_Preview",
        ".katex", ".notranslate", "[translate='no']", "[data-notranslate='true']", "[hidden]",
        "[inert]", "[aria-hidden='true']",
    ].join(",");
    const isProtected = (element: Element) => {
        // 属性型按钮沿用真实 core 的资格；其余 input 仍按输入内容硬剪枝。
        if (actual.getTranslatableControlValueAttribute(element)) return Boolean(element.parentElement?.closest(protectedSelector));
        return Boolean(element.closest(protectedSelector));
    };
    const textSlots = (element: HTMLElement, keepOriginal?: (element: Element) => boolean) => {
        const isProtectedByAdapter = (element: Element) => {
            let current: Element | null = element;
            while (current) {
                if (keepOriginal?.(current)) return true;
                current = current.parentElement;
            }
            return false;
        };
        const slots: Array<{node: Text; prefix: string; source: string; suffix: string}> = [];
        const walker = element.ownerDocument.createTreeWalker(element, 4);
        let current = walker.nextNode();
        while (current) {
            const node = current as Text;
            const source = node.nodeValue ?? "";
            if (source.trim() && node.parentElement && !isProtected(node.parentElement) &&
                !isProtectedByAdapter(node.parentElement) && !node.parentElement.closest('[data-fr-translation-owned="true"]')) {
                slots.push({node, prefix: "", source, suffix: ""});
            }
            current = walker.nextNode();
        }
        return slots;
    };
    const resolveCandidate = (scope: string) => (start: Node | null | undefined) =>
        [...runtime.candidates].reverse().find((candidate) => {
            if (!start || (candidate.scope === 'all' && scope !== 'all') || isProtected(candidate.element) || !runtime.candidateEligible(candidate.element)) return false;
            const key = candidate.nodes?.[0] ?? candidate.element;
            return key === start || candidate.element === start || candidate.element.contains(start);
        }) ?? null;

    return {
        // 属性型按钮标签的安全边界由 core 唯一定义，测试替身不复制其判定规则。
        getTranslatableControlValueAttribute: actual.getTranslatableControlValueAttribute,
        normalizeParagraphTranslationSource: actual.normalizeParagraphTranslationSource,
        normalizeTranslationText: actual.normalizeTranslationText,
        buildSingleTranslationSlots: actual.buildSingleTranslationSlots,
        // 紧凑单译文判定与双语紧裁切检测沿用真实核心实现。
        isCompactSingleTranslationCandidate: actual.isCompactSingleTranslationCandidate,
        hasTightBilingualClip: actual.hasTightBilingualClip,
        createCurrentTranslationResolverBatch: () => (start: Node, scope = 'content') => runtime.realCore
            ? runtime.realCore.resolve(start) : resolveCandidate(scope)(start),
        extractTranslationText: (...args: Parameters<typeof actual.extractTranslationText>) => {
            const [element, keepOriginal] = args;
            runtime.sourceReads(element as HTMLElement);
            if (runtime.realTextExtraction) return actual.extractTranslationText(...args);
            return textSlots(element as HTMLElement, keepOriginal).map(({source}) => source).join("");
        },
        extractTranslationTextFromNodes: (...args: Parameters<typeof actual.extractTranslationTextFromNodes>) =>
            runtime.realTextExtraction ? actual.extractTranslationTextFromNodes(...args)
                : args[0].map((node) => node.textContent ?? "").join(""),
        applyTranslationsToSnapshot: (_snapshot: unknown, translations: readonly string[]) => translations.join(""),
        collectLiveTranslationTextSlots: (...args: Parameters<typeof actual.collectLiveTranslationTextSlots>) =>
            runtime.realSourceSnapshots ? actual.collectLiveTranslationTextSlots(...args) : textSlots(args[0], args[1]),
        createTranslationTextProtectionCache: () => new WeakMap<Element, {
            depth: number;
            protected: boolean;
        }>(),
        createTranslationSourceSnapshot: (...args: Parameters<typeof actual.createTranslationSourceSnapshot>) =>
            runtime.realSourceSnapshots ? actual.createTranslationSourceSnapshot(...args) : ({
                slots: textSlots(args[0], args[1]).map(({source}) => ({source})),
            }),
        // 替身快照没有克隆骨架，按“多槽即可拍平”拼接整段原文；真实拍平判定由 translationCore 覆盖。
        buildWholeBlockTranslationSource: (snapshot: {slots: ReadonlyArray<{source: string}>}) =>
            snapshot.slots.length > 1
                ? snapshot.slots.map(({source}) => source).join("").replace(/\s+/gu, " ").trim()
                : null,
        getComposedParent: (element: Element) => element.parentElement ??
            ((element.getRootNode?.() as {host?: Element})?.host ?? null),
        isProtectedDescendantElement: (element: Element) => element.matches(protectedSelector),
        isTranslationTextElementProtected: (element: Element) => isProtected(element),
        getCurrentTranslationCore: (scope = "content") => runtime.realCore ?? ({
            adapters: runtime.adapters,
            textOptions: (options?: import('@/src/core/translation/public').TranslationTextProtectionOptions) => options,
            shouldStayOriginal: (element: Element) => (scope !== "all" && Boolean(element.closest("[data-content-excluded]"))) || runtime.adapters.some(adapter =>
                adapter.shouldStayOriginal?.(element, {url: new URL('https://example.com')})),
            shouldIgnoreMutation: runtime.ignoreMutation,
            inspect: (element: HTMLElement) => ({
                candidate: [...runtime.candidates].reverse().find((candidate) =>
                    (candidate.scope !== "all" || scope === "all") && candidate.element === element && !isProtected(candidate.element) && runtime.candidateEligible(element)),
            }),
            resolve: resolveCandidate(scope),
            createSynchronousResolver: () => resolveCandidate(scope),
            *discoverSteps() {
                for (const segment of document.querySelectorAll<HTMLElement>(
                    '[data-fr-translation-segment="true"]',
                )) {
                    yield {phase: "enter", element: segment};
                }
                for (const candidate of runtime.candidates) {
                    if (scope === "all") yield {phase: "enter", element: candidate.element};
                    if (candidate.scope === "all" && scope !== "all") continue;
                    if (isProtected(candidate.element) || !runtime.candidateEligible(candidate.element)) continue;
                    if (candidate.element.matches('[data-fr-translation-segment="true"]') ||
                        candidate.element.querySelector('[data-fr-translation-segment="true"]')) continue;
                    yield {
                        phase: "exit",
                        element: candidate.element,
                        candidate,
                    };
                }
            },
        }),
        getOpenShadowRoots: () => [],
        getTranslationCandidateKey: (candidate: {element: HTMLElement; nodes?: readonly Node[]}) =>
            candidate.nodes?.[0] ?? candidate.element,
        parseTranslationSlots: () => runtime.parsedSlots,
        resolveTranslationCandidate: (start: Node | null | undefined) =>
            [...runtime.candidates].reverse().find((candidate) => candidate.element === start),
        resolveTranslationCandidateAtPoint: (x: number, y: number, scope = 'content') => {
            runtime.pointCalls.push([x, y, scope]);
            const candidate = runtime.pointCandidate;
            if (!candidate || isProtected(candidate.element) || (candidate.scope === 'all' && scope !== 'all')) return null;
            return scope === 'all' ? {...candidate, scope: 'all'} : candidate;
        },
        selectPreferredTranslationCandidate: (
            existing: {element: HTMLElement; adapterId?: string},
            candidate: {element: HTMLElement; adapterId?: string},
        ) => candidate.adapterId ? candidate : existing,
        serializeTranslationSlots: (origins: readonly string[]) => ({
            payload: origins.map((origin, index) => [
                `___FLUENTREAD_test_${index}_BEGIN___`,
                origin,
                `___FLUENTREAD_test_${index}_END___`,
            ].join("\n")).join("\n"),
        }),
    };
});

import {
    autoTranslateEnglishPage,
    getFullPageTranslationFrameState,
    getFullPageTranslationSessionId,
    readFullPageUnchangedCompletion,
    translateTarget,
    cancelPendingHoverTranslation,
    handleTranslation,
    isFullPageTranslationActive,
    invalidateFullPageTranslationSessionCache,
    resetFullPageTranslationRouteState,
    restoreOriginalContent,
    restoreTranslationOwner,
} from "@/src/features/full-page-translation/content/runtime";
import {beginTranslation, getTranslationState} from "@/src/features/full-page-translation/content/state";
import {resolveFullPageVisibilityAnchor} from '@/src/features/full-page-translation/content/visibilityAnchor';
import * as personalCorrectionRuntime from '@/src/features/full-page-translation/content/personalCorrections';
import * as hoverRemountRecovery from '@/src/features/full-page-translation/content/hoverRemountRecovery';
import {personalCorrections} from '@/src/services/personal-corrections/public';
import {syncPageTranslationDisplayMode} from '@/src/features/full-page-translation/content/displayMode';
import {toggleTranslationSection} from '@/src/features/full-page-translation/content/sectionTranslation';
import {createBilingualRemountCapitulationRegistry} from '@/src/features/full-page-translation/content/bilingualRemount';
import {resetFullPageRouteSession, type FullPageRouteLifecycleSession} from '@/src/features/full-page-translation/content/routeLifecycle';
import {removeScheduledForStateTarget} from '@/src/features/full-page-translation/content/runtimeMutationOwnership';
import type {FullPageSession} from '@/src/features/full-page-translation/content/fullPageSession';
import {getFullPageTranslationDiagnostic, getTranslationToolbarStatus, subscribeTranslationToolbarStatus} from '@/src/features/full-page-translation/content/stateNotification';
import {
    getFullPageTranslationProgress,
    runFullPageFailureAction,
    subscribeFullPageTranslationProgress,
    type FullPageTranslationProgress,
} from '@/src/features/full-page-translation/progress';
import {
    captureFullPageTranslationConfig,
    clearFullPageTranslationRequestCache,
    getFullPageTranslationCandidateConcurrency,
    getTranslationInvocationIdentity,
    translateTextSlots,
    type FullPageTranslationConfigSnapshot,
    type FullPageTranslationSessionCache,
} from '@/src/features/full-page-translation/content/translationRequest';
import {
    bindFullPageRequestSessionAttempt,
    createFullPageRequestSessionState,
    disposeFullPageRequestSession,
    getHoverTranslationRequestSession,
    invalidateContextSensitiveRequestCache,
    invalidateFullPageRequestSessionCache,
    invalidateFullPageRequestSessionForRoute,
    invalidateHoverTranslationRequestSession,
    resetHoverTranslationRequestSession,
} from '@/src/features/full-page-translation/content/requestSession';
import type {TranslationQueueSession} from '@/src/services/translation/queue';

function singleTranslationText(owner: HTMLElement): string {
    return Array.from(owner.querySelectorAll<HTMLElement>('.fluent-read-single-slot'))
        .map((host) => host.getAttribute('aria-label') ?? '')
        .join('');
}

class TestIntersectionObserver {
    static instances: TestIntersectionObserver[] = [];

    readonly observed = new Set<Element>();
    readonly observe = vi.fn((target: Element) => this.observed.add(target));
    readonly unobserve = vi.fn((target: Element) => this.observed.delete(target));
    readonly disconnect = vi.fn(() => this.observed.clear());

    constructor(private readonly callback: IntersectionObserverCallback) {
        TestIntersectionObserver.instances.push(this);
    }

    emit(target: Element, isIntersecting: boolean): void {
        this.callback([{target, isIntersecting} as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
}

class TestMutationObserver {
    static instances: TestMutationObserver[] = [];

    readonly observed = new Map<Node, MutationObserverInit>();
    readonly observe = vi.fn((root: Node, options: MutationObserverInit) => this.observed.set(root, options));
    readonly disconnect = vi.fn(() => this.observed.clear());
    readonly takeRecords = vi.fn(() => [] as MutationRecord[]);

    constructor(private readonly callback: MutationCallback) {
        TestMutationObserver.instances.push(this);
    }

    emit(records: MutationRecord[]): void {
        this.callback(records, this as unknown as MutationObserver);
    }

    /** 模拟浏览器的注册范围与属性过滤，避免直接注入回调掩盖漏掉 observe 的缺陷。 */
    emitRegistered(records: MutationRecord[]): void {
        const delivered = records.filter(record => [...this.observed].some(([root, options]) =>
            (root === record.target || options.subtree && root.contains(record.target)) &&
            (record.type === 'attributes' ? options.attributes &&
                (!options.attributeFilter || options.attributeFilter.includes(record.attributeName!))
                : record.type === 'childList' ? options.childList : options.characterData)));
        if (delivered.length) this.emit(delivered);
    }
}

const replacedGlobals = new Map<PropertyKey, PropertyDescriptor | undefined>();

function replaceGlobal(name: PropertyKey, value: unknown): void {
    if (!replacedGlobals.has(name)) replacedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, {configurable: true, writable: true, value});
}

function setLayoutBox(element: Element, width: number, height: number): void {
    const rect = {width, height, top: 0, right: width, bottom: height, left: 0, x: 0, y: 0};
    Object.defineProperty(element, "getClientRects", {
        configurable: true,
        value: () => width > 0 && height > 0
            ? Object.assign([rect], {item: (index: number) => index === 0 ? rect : null})
            : Object.assign([], {item: () => null}),
    });
}

function setViewportRect(element: Element, initialTop: number, height = 80): (top: number) => void {
    let top = initialTop;
    Object.defineProperty(element, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({
            width: 600,
            height,
            top,
            bottom: top + height,
            left: 0,
            right: 600,
            x: 0,
            y: top,
        }),
    });
    return (nextTop: number) => { top = nextTop; };
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return {promise, resolve, reject};
}

function translationSnapshot(
    overrides: Partial<FullPageTranslationConfigSnapshot> = {},
): FullPageTranslationConfigSnapshot {
    return {
        service: 'microsoft',
        model: 'microsoft-default',
        thinking: false,
        sourceLanguage: 'en',
        targetLanguage: 'zh',
        useCache: true,
        enableAIContext: false,
        enableAIMultiSegment: false,
        displayMode: 'bilingual',
        style: 0,
        ...overrides,
    };
}

async function finishScheduledWork(): Promise<void> {
    await vi.runAllTimersAsync();
    await Promise.resolve();
    await Promise.resolve();
}

async function collectAIRequest<T>(pending: Promise<T>): Promise<T> {
    // 跨 drain 切片和异步来源准备的收集窗口使用真实任务；提前接管拒绝，避免推进
    // fake timers 时 provider 立即失败而被测试运行器误报为未处理拒绝。
    const outcome = pending.then(
        value => ({ok: true as const, value}),
        error => ({ok: false as const, error}),
    );
    await vi.advanceTimersByTimeAsync(40);
    const result = await outcome;
    if (!result.ok) throw result.error;
    return result.value;
}

async function waitForRequestCount(expected: number): Promise<void> {
    for (let attempt = 0; attempt < 20 && runtime.requests.mock.calls.length < expected; attempt += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
    }
    expect(runtime.requests).toHaveBeenCalledTimes(expected);
}

async function waitForObservedCandidateCount(
    observer: TestIntersectionObserver,
    expected: number,
): Promise<void> {
    for (let attempt = 0; attempt < 20 && observer.observed.size < expected; attempt += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(5);
    }
    expect(observer.observed.size).toBe(expected);
}

describe("全文翻译可见性锚点", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        runtime.candidates = [];
        runtime.pointCandidate = null;
        runtime.pointCalls = [];
        runtime.requests.mockReset();
        runtime.requests.mockImplementation(async (origins) => origins.map((origin) => `译:${origin}`));
        runtime.requestOptions = [];
        runtime.requestContexts = [];
        runtime.renderOptions = [];
        runtime.parsedSlots = null;
        runtime.nativeBatchEnabled = false;
        runtime.cancelQueue.mockReset();
        runtime.retryCallbacks = [];
        runtime.showTranslationRetryWait.mockClear();
        runtime.config.on = true;
        runtime.config.personalCorrectionsEnabled = false;
        runtime.config.service = "microsoft";
        runtime.config.model = {microsoft: "microsoft-default", freeTranslation: "free-default"};
        runtime.config.customModel = {};
        runtime.config.modelThinking = {};
        runtime.config.from = "en";
        runtime.config.to = "zh";
        runtime.config.pageSourceLanguageOnly = false;
        runtime.config.excludedLanguages = [];
        runtime.config.useCache = true;
        runtime.config.enableAIContext = false;
        runtime.config.enableAIMultiSegment = false;
        runtime.config.aiMultiSegmentMaxSegments = 8;
        runtime.config.aiMultiSegmentMaxCharacters = 2_000;
        runtime.config.nativeBatchTranslationEnabled = {};
        runtime.config.display = 0;
        runtime.config.style = 0;
        runtime.config.longParagraphLineBreakEnabled = false;
        runtime.config.translationBeforeOriginal = false;
        runtime.config.fullPageTranslationMode = "viewport";
        runtime.config.eagerTranslationCharacters = 0;
        runtime.config.translationScope = "content";
        runtime.config.maxConcurrentTranslations = 3;
        runtime.ensureTranslationTruncationLayout.mockClear();
        runtime.clearlyTargetLanguage.mockReset();
        runtime.clearlyTargetLanguage.mockReturnValue(false);
        runtime.skipWithEvidence.mockReset().mockResolvedValue(false);
        TestIntersectionObserver.instances = [];
        TestMutationObserver.instances = [];
        runtime.adapters = [];
        runtime.realCore = null;
        runtime.realTextExtraction = false;
        runtime.realSourceSnapshots = false;
        runtime.candidateEligible.mockReset().mockReturnValue(true);
        runtime.ignoreMutation.mockReset().mockReturnValue(false);
        runtime.sourceReads.mockClear();

        const {window, document} = parseHTML("<html><head><title>Fixture</title></head><body></body></html>");
        Object.defineProperty(document, 'visibilityState', {configurable: true, writable: true, value: 'visible'});
        replaceGlobal("window", window);
        replaceGlobal("document", document);
        replaceGlobal("Node", window.Node);
        replaceGlobal("Element", window.Element);
        replaceGlobal("HTMLElement", window.HTMLElement);
        replaceGlobal("Text", window.Text);
        replaceGlobal("ShadowRoot", window.ShadowRoot);
        replaceGlobal("DOMParser", window.DOMParser);
        replaceGlobal("MutationObserver", TestMutationObserver);
        replaceGlobal("IntersectionObserver", TestIntersectionObserver);
        Object.defineProperty(window, "setTimeout", {configurable: true, value: globalThis.setTimeout});
        Object.defineProperty(window, "clearTimeout", {configurable: true, value: globalThis.clearTimeout});
    });

    afterEach(() => {
        restoreOriginalContent();
        resetFullPageTranslationRouteState();
        runtime.realCore = null;
        vi.clearAllTimers();
        for (const [name, descriptor] of replacedGlobals) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor);
            else Reflect.deleteProperty(globalThis, name);
        }
        replacedGlobals.clear();
        // 先恢复自定义全局，再卸载 fake timers，不能把旧 fake performance 装回真实时钟环境。
        vi.useRealTimers();
    });

    it('可见性锚点跳过无法读取的布局盒，并优先找到开放 ShadowRoot 内的渲染盒', () => {
        document.body.innerHTML = '<div id="candidate"><span id="broken"></span><div id="host"><span id="light"></span></div></div>';
        const candidate = document.querySelector<HTMLElement>('#candidate')!;
        const broken = document.querySelector<HTMLElement>('#broken')!;
        const host = document.querySelector<HTMLElement>('#host')!;
        const light = document.querySelector<HTMLElement>('#light')!;
        const shadow = host.attachShadow({mode: 'open'});
        const inner = document.createElement('span'); shadow.append(inner);
        setLayoutBox(candidate, 0, 0); setLayoutBox(host, 0, 0);
        Object.defineProperty(candidate, 'getClientRects', {configurable: true, value: () => [{width: 0, height: 20}, {width: 10, height: 0}]});
        setLayoutBox(light, 100, 20); setLayoutBox(inner, 80, 20);
        Object.defineProperty(broken, 'getClientRects', {configurable: true, value: () => {throw new Error('stale layout');}});
        expect(resolveFullPageVisibilityAnchor(candidate)).toBe(inner);
        inner.remove();
        expect(resolveFullPageVisibilityAnchor(candidate)).toBe(light);
    });

    it('公开 ShadowRoot 挂载事件翻译迟到正文，恢复后事件不会重启已结束会话', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        runtime.realTextExtraction = true;
        runtime.realSourceSnapshots = true;
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com')});
        document.body.innerHTML = '<main><div id="host"></div><div id="after-restore"></div></main>';
        const host = document.querySelector<HTMLElement>('#host')!;
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();

        const shadow = host.attachShadow({mode: 'open'});
        shadow.innerHTML = '<p>This paragraph arrives in a shadow component after translation starts.</p>';
        const paragraph = shadow.querySelector<HTMLElement>('p')!;
        setLayoutBox(paragraph, 600, 80);
        host.dispatchEvent(new window.CustomEvent('fluentread-open-shadow-root', {bubbles: true, composed: true}));
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(runtime.requests).toHaveBeenCalledWith([
            'This paragraph arrives in a shadow component after translation starts.',
        ]);
        expect(paragraph.querySelector('.fluent-read-bilingual-content')?.textContent)
            .toBe('译:This paragraph arrives in a shadow component after translation starts.');
        expect(TestMutationObserver.instances.some(observer => observer.observed.has(shadow))).toBe(true);

        restoreOriginalContent();
        expect(paragraph.textContent).toBe('This paragraph arrives in a shadow component after translation starts.');
        expect(paragraph.querySelector('[data-fr-translation-owned="true"]')).toBeNull();
        const nextHost = document.querySelector<HTMLElement>('#after-restore')!;
        const nextShadow = nextHost.attachShadow({mode: 'open'});
        nextShadow.innerHTML = '<p>This later shadow paragraph must stay original after restore.</p>';
        const nextParagraph = nextShadow.querySelector<HTMLElement>('p')!;
        setLayoutBox(nextParagraph, 600, 80);
        nextHost.dispatchEvent(new window.CustomEvent('fluentread-open-shadow-root', {bubbles: true, composed: true}));
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(nextParagraph.textContent).toBe('This later shadow paragraph must stay original after restore.');
        expect(nextParagraph.querySelector('[data-fr-translation-owned="true"]')).toBeNull();
    });

    it('公开清理会话缓存后新可见段落请求新译文，并保留已展示的译文', async () => {
        runtime.config.display = 1;
        runtime.realTextExtraction = true;
        runtime.realSourceSnapshots = true;
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com')});
        const source = 'The same paragraph appears again as the reader scrolls down.';
        document.body.innerHTML = `<main><p>${source}</p><p>${source}</p><p>${source}</p></main>`;
        const [first, second, third] = Array.from(document.querySelectorAll<HTMLElement>('p'));
        [first!, second!, third!].forEach((paragraph, index) => {
            setLayoutBox(paragraph, 600, 80);
            setViewportRect(paragraph, index * 4000);
        });
        runtime.requests.mockResolvedValueOnce(['清理前的已缓存译文']).mockResolvedValueOnce(['清理后重新取得的译文']);
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const observer = TestIntersectionObserver.instances[0]!;
        observer.emit(first!, true);
        await finishScheduledWork();
        expect(first!.querySelector('.fluent-read-bilingual-content')?.textContent).toBe('清理前的已缓存译文');
        observer.emit(second!, true);
        await finishScheduledWork();
        expect(second!.querySelector('.fluent-read-bilingual-content')?.textContent).toBe('清理前的已缓存译文');
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(runtime.requests).toHaveBeenCalledWith([source]);

        invalidateFullPageTranslationSessionCache();
        observer.emit(third!, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requests).toHaveBeenLastCalledWith([source]);
        expect(third!.querySelector('.fluent-read-bilingual-content')?.textContent).toBe('清理后重新取得的译文');
        expect(first!.querySelector('.fluent-read-bilingual-content')?.textContent).toBe('清理前的已缓存译文');
        expect(second!.querySelector('.fluent-read-bilingual-content')?.textContent).toBe('清理前的已缓存译文');
    });

    describe('按钮属性变化与独立重扫就绪顺序', () => {
        function inputFixture(type = 'button', value = 'Save draft') {
            replaceGlobal('performance', {now: () => Date.now()});
            runtime.config.translationScope = 'all';
            runtime.config.fullPageTranslationMode = 'all';
            runtime.realTextExtraction = true;
            runtime.realSourceSnapshots = true;
            document.body.innerHTML = `<input id="action" type="${type}" value="${value}">`;
            const input = document.querySelector<HTMLElement>('#action')!;
            setLayoutBox(input, 200, 30);
            runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com'), scope: 'all'});
            return input;
        }
        function inputMutation(input: HTMLElement, attribute: string, value: string | null) {
            const oldValue = input.getAttribute(attribute);
            if (value === null) input.removeAttribute(attribute);
            else input.setAttribute(attribute, value);
            TestMutationObserver.instances.find(observer => observer.observed.has(document.documentElement))!.emitRegistered([
                {type: 'attributes', target: input, attributeName: attribute, oldValue, addedNodes: [], removedNodes: []} as unknown as MutationRecord,
            ]);
        }

        it('按钮标签 value 更新会重译，插件自身写入不重启，恢复保留最新宿主标签', async () => {
            const input = inputFixture();
            autoTranslateEnglishPage(); await finishScheduledWork();
            expect(input.getAttribute('value')).toBe('译:Save draft');
            const originalState = getTranslationState(input)!;
            TestMutationObserver.instances[0]!.emitRegistered([
                {type: 'attributes', target: input, attributeName: 'value', oldValue: 'Save draft', addedNodes: [], removedNodes: []} as unknown as MutationRecord,
            ]);
            await finishScheduledWork();
            expect(getTranslationState(input)).toBe(originalState);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            inputMutation(input, 'value', 'Publish changes');
            expect(originalState.controller.signal.aborted).toBe(true);
            await finishScheduledWork();
            expect(input.getAttribute('value')).toBe('译:Publish changes');
            expect(runtime.requests.mock.calls.flat(2)).toEqual(['Save draft', 'Publish changes']);
            restoreOriginalContent();
            expect(input.getAttribute('value')).toBe('Publish changes');
        });

        it.each(['type', 'name'] as const)('按钮 %s 失去资格时即使正在滚动也立即恢复，重新符合资格后可继续', async attribute => {
            const input = inputFixture('submit');
            autoTranslateEnglishPage(); await finishScheduledWork();
            const state = getTranslationState(input)!;
            expect(input.getAttribute('value')).toBe('译:Save draft');
            document.dispatchEvent(new window.Event('scroll'));
            inputMutation(input, attribute, attribute === 'type' ? 'text' : 'commit');
            expect(state.controller.signal.aborted).toBe(true);
            expect(getTranslationState(input)).toBeUndefined();
            expect(input.getAttribute('value')).toBe('Save draft');
            await finishScheduledWork();
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            inputMutation(input, attribute, attribute === 'type' ? 'submit' : null);
            await finishScheduledWork();
            expect(input.getAttribute('value')).toBe('译:Save draft');
            expect(getTranslationState(input)?.phase).toBe('translated');
            restoreOriginalContent();
            expect(input.getAttribute('value')).toBe('Save draft');
        });

        it('按钮请求在途新增提交 name 会取消旧提交，迟到结果不改写表单值', async () => {
            const input = inputFixture('submit'), pending = deferred<string[]>();
            runtime.requests.mockReturnValueOnce(pending.promise);
            autoTranslateEnglishPage(); await vi.advanceTimersByTimeAsync(60); await waitForRequestCount(1);
            const state = getTranslationState(input)!;
            inputMutation(input, 'name', 'commit');
            expect(state.controller.signal.aborted).toBe(true);
            pending.resolve(['过期按钮译文']); await finishScheduledWork();
            expect(input.getAttribute('value')).toBe('Save draft');
            expect(getTranslationState(input)).toBeUndefined();
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        });

        it.each(['type 先记录', 'value 先记录'] as const)('宿主同轮改 type 和 value 时恢复保留最终新值：%s', async order => {
            const input = inputFixture();
            autoTranslateEnglishPage(); await finishScheduledWork();
            const state = getTranslationState(input)!;
            const previousValue = input.getAttribute('value');
            input.setAttribute('type', 'text'); input.setAttribute('value', 'Host-owned replacement');
            const records = [
                {type: 'attributes', target: input, attributeName: 'type', oldValue: 'button', addedNodes: [], removedNodes: []},
                {type: 'attributes', target: input, attributeName: 'value', oldValue: previousValue, addedNodes: [], removedNodes: []},
            ] as unknown as MutationRecord[];
            if (order === 'value 先记录') records.reverse();
            TestMutationObserver.instances[0]!.emitRegistered(records);
            expect(state.controller.signal.aborted).toBe(true);
            expect(getTranslationState(input)).toBeUndefined();
            expect(input.getAttribute('value')).toBe('Host-owned replacement');
            await finishScheduledWork(); restoreOriginalContent();
            expect(input.getAttribute('value')).toBe('Host-owned replacement');
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        });

        it('普通输入值及密码值的属性变化不产生翻译状态或请求', async () => {
            const input = inputFixture('text', 'Typed private text');
            autoTranslateEnglishPage(); await finishScheduledWork();
            inputMutation(input, 'value', 'Updated private text');
            inputMutation(input, 'type', 'password'); inputMutation(input, 'name', 'password');
            await finishScheduledWork();
            expect(runtime.requests).not.toHaveBeenCalled(); expect(getTranslationState(input)).toBeUndefined();
            restoreOriginalContent(); expect(input.getAttribute('value')).toBe('Updated private text');
        });

        it.each(['同一批变化', '冷却等待开始后'] as const)('整页根冷却不阻塞%s的 ShadowRoot 新正文，冷却结束后仍重扫整页', async timing => {
            replaceGlobal('performance', {now: () => Date.now()});
            runtime.config.fullPageTranslationMode = 'all'; runtime.config.display = 1;
            document.body.innerHTML = '<div id="host"></div>';
            const host = document.querySelector<HTMLElement>('#host')!, shadow = host.attachShadow({mode: 'open'});
            shadow.innerHTML = '<p>Initial shadow paragraph remains readable.</p>';
            setLayoutBox(shadow.firstElementChild!, 400, 60);
            runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com')});
            const discover = vi.spyOn(runtime.realCore, 'discoverSteps');
            autoTranslateEnglishPage(); await vi.advanceTimersByTimeAsync(100);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            const observer = TestMutationObserver.instances[0]!;
            expect(observer.observed.has(shadow)).toBe(true);
            discover.mockClear();
            const late = document.createElement('p'); late.textContent = 'A newly opened shadow paragraph should translate without waiting for the page.';
            shadow.appendChild(late); setLayoutBox(late, 400, 60);
            const pageMutation = {type: 'childList', target: document.documentElement, addedNodes: [document.body], removedNodes: []} as unknown as MutationRecord;
            const shadowMutation = {type: 'childList', target: shadow, addedNodes: [late], removedNodes: []} as unknown as MutationRecord;
            if (timing === '同一批变化') observer.emitRegistered([pageMutation, shadowMutation]);
            else {
                observer.emitRegistered([pageMutation]);
                await vi.advanceTimersByTimeAsync(60);
                observer.emitRegistered([shadowMutation]);
            }
            await vi.advanceTimersByTimeAsync(100);
            expect(late.querySelector('.fluent-read-bilingual-content')?.textContent).toBe(`译:${late.firstChild!.textContent}`);
            expect(discover.mock.calls.map(([root]) => root)).toContain(shadow);
            expect(discover.mock.calls.map(([root]) => root)).not.toContain(document.documentElement);
            await vi.advanceTimersByTimeAsync(1000);
            expect(discover.mock.calls.map(([root]) => root)).toContain(document.documentElement);
            expect(runtime.requests).toHaveBeenCalledTimes(2);
        });

        it('只有冷却根待扫时按到期时间等待，恢复结束会话后不再唤醒', async () => {
            const readClock = vi.fn(() => Date.now()); replaceGlobal('performance', {now: readClock});
            runtime.config.fullPageTranslationMode = 'all';
            runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com')});
            const discover = vi.spyOn(runtime.realCore, 'discoverSteps');
            autoTranslateEnglishPage(); await vi.advanceTimersByTimeAsync(100); discover.mockClear();
            const record = {type: 'childList', target: document.documentElement, addedNodes: [document.body], removedNodes: []} as unknown as MutationRecord;
            TestMutationObserver.instances[0]!.emitRegistered([record]);
            await vi.advanceTimersByTimeAsync(100); readClock.mockClear();
            await vi.advanceTimersByTimeAsync(400);
            expect(discover).not.toHaveBeenCalled(); expect(readClock).not.toHaveBeenCalled();
            restoreOriginalContent();
            TestMutationObserver.instances[0]!.emit([record]);
            await vi.advanceTimersByTimeAsync(1500);
            expect(discover).not.toHaveBeenCalled(); expect(runtime.requests).not.toHaveBeenCalled();
        });
    });

    describe('popup display mode synchronization', () => {
        function displayFixture(display = 1) {
            runtime.config.display = display; runtime.config.fullPageTranslationMode = 'all';
            runtime.realTextExtraction = true; runtime.realSourceSnapshots = true;
            document.body.innerHTML = '<main><p>First public paragraph to translate.</p></main>';
            const main = document.querySelector<HTMLElement>('main')!, owner = main.firstElementChild as HTMLElement;
            setLayoutBox(owner, 600, 80);
            runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com')});
            return {owner, main};
        }
        it.each([0, 1])('in-flight display=%s follows the new global mode; new DOM keeps the same session and requests each paragraph once', async display => {
            const {owner, main} = displayFixture(display), pending = deferred<string[]>();
            runtime.requests.mockReturnValueOnce(pending.promise); autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(60); await waitForRequestCount(1);
            runtime.config.display = display === 0 ? 1 : 0;
            syncPageTranslationDisplayMode(runtime.config.display);
            pending.resolve(['第一段译文']); await finishScheduledWork();
            expect(getTranslationState(owner)?.mode).toBe(display === 0 ? 'bilingual' : 'single');
            const session = getFullPageTranslationFrameState().sessionId;
            const added = document.createElement('p'); added.textContent = 'A second public paragraph added after the display switch.';
            main.appendChild(added); setLayoutBox(added, 600, 80);
            TestMutationObserver.instances.findLast(observer => observer.observed.has(document.documentElement))!.emitRegistered([
                {type: 'childList', target: main, addedNodes: [added], removedNodes: []} as unknown as MutationRecord,
            ]);
            await finishScheduledWork();
            expect(getTranslationState(added)?.mode).toBe(display === 0 ? 'bilingual' : 'single');
            expect(getFullPageTranslationFrameState().sessionId).toBe(session);
            expect(runtime.requests).toHaveBeenCalledTimes(2);
            const oldArtifacts = [...owner.querySelectorAll('[data-fr-translation-owned]')];
            runtime.config.display = display; syncPageTranslationDisplayMode(display);
            TestMutationObserver.instances.findLast(observer => observer.observed.has(document.documentElement))!.emitRegistered([
                {type: 'childList', target: owner, addedNodes: [...owner.querySelectorAll('[data-fr-translation-owned]')],
                    removedNodes: oldArtifacts} as unknown as MutationRecord,
            ]);
            await finishScheduledWork();
            expect(getTranslationState(owner)?.mode).toBe(display === 0 ? 'single' : 'bilingual');
            expect(getTranslationState(added)?.mode).toBe(display === 0 ? 'single' : 'bilingual');
            expect(runtime.requests).toHaveBeenCalledTimes(2);
            restoreOriginalContent();
            expect(owner.textContent).toBe('First public paragraph to translate.');
            expect(document.querySelector('[data-fr-translation-owned]')).toBeNull();
        });
        it('explicit bilingual override keeps the frozen bilingual request when global mode changes', async () => {
            const {owner} = displayFixture();
            autoTranslateEnglishPage({displayMode: 'bilingual'});
            await finishScheduledWork();
            runtime.config.display = 0; syncPageTranslationDisplayMode(0); await finishScheduledWork();
            expect(getTranslationState(owner)?.mode).toBe('bilingual');
            expect(owner.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        });
        it('Google Translate switches between bilingual and translation-only when global mode changes without re-requesting', async () => {
            const {owner} = displayFixture();
            runtime.config.service = 'google';
            autoTranslateEnglishPage({});
            await finishScheduledWork();
            expect(getTranslationState(owner)?.mode).toBe('bilingual');
            runtime.config.display = 0; syncPageTranslationDisplayMode(0); await finishScheduledWork();
            expect(getTranslationState(owner)?.mode).toBe('single');
            expect(owner.querySelector('.fluent-read-single-slot')).not.toBeNull();
            expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        });
    });

    describe('Mastodon automatic shell policy lifecycle', () => {
        function fixture() {
            runtime.config.display = 1; runtime.config.fullPageTranslationMode = 'all';
            runtime.realTextExtraction = true; runtime.realSourceSnapshots = true;
            document.body.innerHTML = '<div id="mastodon" class="app-holder notranslate"><main><article><div class="status__content"><div class="status__content__text translate"><p id="post">A public sentence owned by the current application shell.</p></div></div></article></main></div>';
            const owner = document.querySelector<HTMLElement>('#post')!;
            const shell = document.querySelector<HTMLElement>('#mastodon')!;
            setLayoutBox(owner, 600, 80);
            const configure = (changes = {}) => {runtime.realCore = new TranslationCandidateCore({
                url: new URL('https://mastodon.social/@Mastodon'),
                adapters: composeSiteAdapters(builtinSiteRulePack, {...normalizeSiteAdaptationSettings(undefined), ...changes}),
            });};
            configure();
            const revoke = (change: string, deliver: boolean) => {
                const records: MutationRecord[] = [];
                if (change === 'move') {
                    const other = document.createElement('div'); other.className = 'notranslate'; document.body.append(other);
                    const main = shell.firstElementChild!; other.append(main);
                    records.push({type: 'childList', target: shell, addedNodes: [], removedNodes: [main]} as unknown as MutationRecord,
                        {type: 'childList', target: other, addedNodes: [main], removedNodes: []} as unknown as MutationRecord);
                } else if (change === 'disabled' || change === 'override') {
                    configure(change === 'disabled' ? {disabledRuleIds: ['mastodon']} : {custom: {version: 1, rules: [{
                        id: 'mastodon', name: 'User rule', match: {hosts: ['mastodon.social']}, content: [{css: ['p']}],
                    }]}});
                    shell.classList.add('settings-changed');
                    records.push({type: 'attributes', target: shell, attributeName: 'class', addedNodes: [], removedNodes: []} as unknown as MutationRecord);
                } else {
                    shell.setAttribute(change, change === 'id' ? 'another-app' : 'no');
                    records.push({type: 'attributes', target: shell, attributeName: change, addedNodes: [], removedNodes: []} as unknown as MutationRecord);
                }
                if (deliver) TestMutationObserver.instances[0]!.emitRegistered(records);
            };
            return {owner, shell, revoke};
        }
        it.each(['id', 'translate', 'move', 'disabled', 'override'])('rejects a slow result after %s revokes automatic permission before observer delivery', async change => {
            // 本例验证撤销后的提交归属；发现预算必须与受控计时器共用时钟。
            replaceGlobal('performance', {now: () => Date.now()});
            const {owner, revoke} = fixture(); const pending = deferred<string[]>();
            runtime.requests.mockReturnValueOnce(pending.promise); autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(60); await waitForRequestCount(1);
            revoke(change, false); pending.resolve(['旧译文不应提交']); await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
            expect(getTranslationState(owner)).toBeUndefined();
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        });
        it.each(['id', 'translate', 'move', 'disabled', 'override'])('restores translated source when %s revokes automatic permission', async change => {
            const {owner, revoke} = fixture(); autoTranslateEnglishPage(); await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
            revoke(change, true); await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
            expect(getTranslationState(owner)).toBeUndefined();
            expect(owner.textContent).toBe('A public sentence owned by the current application shell.');
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        });
        it('preserves policy through restore, retranslation and equivalent owner remount', async () => {
            const {owner, revoke} = fixture(); autoTranslateEnglishPage(); await finishScheduledWork();
            expect(getTranslationState(owner)?.applicationShellPolicyId).toBe('mastodon');
            restoreOriginalContent(); expect(getTranslationState(owner)).toBeUndefined();
            autoTranslateEnglishPage(); await finishScheduledWork();
            expect(getTranslationState(owner)?.applicationShellPolicyId).toBe('mastodon');
            const parent = owner.parentElement!; const replacement = owner.cloneNode(true) as HTMLElement;
            replacement.querySelectorAll('[data-fr-translation-owned]').forEach(node => node.remove());
            owner.replaceWith(replacement);
            TestMutationObserver.instances.findLast(observer => observer.observed.has(document.documentElement))!.emitRegistered([
                {type: 'childList', target: parent, addedNodes: [replacement], removedNodes: [owner]} as unknown as MutationRecord,
            ]);
            await finishScheduledWork();
            expect(getTranslationState(replacement)?.applicationShellPolicyId).toBe('mastodon');
            expect(replacement.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
            expect(runtime.requests).toHaveBeenCalledTimes(2);
            // fixture 的第一个 observer 已停止；当前 session 必须收到同一原站属性变化。
            revoke('translate', false);
            TestMutationObserver.instances.findLast(observer => observer.observed.has(document.documentElement))!.emitRegistered([
                {type: 'attributes', target: document.getElementById('mastodon'), attributeName: 'translate', addedNodes: [], removedNodes: []} as unknown as MutationRecord,
            ]);
            await finishScheduledWork();
            expect(replacement.querySelector('.fluent-read-bilingual-content')).toBeNull();
            expect(getTranslationState(replacement)).toBeUndefined();
        });
        it('rejects remount into another protected application even with identical source and copied output', async () => {
            const {owner, shell} = fixture(); autoTranslateEnglishPage(); await finishScheduledWork();
            const replacement = shell.cloneNode(true) as HTMLElement; replacement.id = 'another-app';
            shell.replaceWith(replacement);
            TestMutationObserver.instances[0]!.emitRegistered([
                {type: 'childList', target: document.body, addedNodes: [replacement], removedNodes: [shell]} as unknown as MutationRecord,
            ]);
            await finishScheduledWork();
            expect(getTranslationState(replacement.querySelector<HTMLElement>('#post')!)).toBeUndefined();
            expect(replacement.querySelector('.fluent-read-bilingual-content')).toBeNull();
            expect(getTranslationState(owner)).toBeUndefined();
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        });
        it('preserves policy when switching the translation profile requires a fresh resolve', async () => {
            const {owner, revoke} = fixture(); autoTranslateEnglishPage(); await finishScheduledWork();
            const candidate = runtime.realCore!.resolve(owner)!;
            expect(candidate.applicationShellPolicyId).toBeUndefined();
            await translateTarget(candidate, 'bilingual', true, undefined, translationSnapshot({service: 'google'}));
            await finishScheduledWork();
            expect(getTranslationState(owner)?.applicationShellPolicyId).toBe('mastodon');
            expect(runtime.requests).toHaveBeenCalledTimes(2);
            revoke('id', true); await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
        });
        it('preserves policy when changed source forces automatic repair to resolve and translate again', async () => {
            const {owner, revoke} = fixture(); autoTranslateEnglishPage(); await finishScheduledWork();
            const candidate = runtime.realCore!.discover(owner)[0]!;
            owner.firstChild!.nodeValue = 'The website published a new public sentence.';
            const retranslating = translateTarget(candidate, 'bilingual', true);
            await finishScheduledWork(); await retranslating;
            expect(owner.querySelector('.fluent-read-bilingual-content')?.textContent).toContain('new public sentence');
            expect(getTranslationState(owner)?.applicationShellPolicyId).toBe('mastodon');
            expect(runtime.requests).toHaveBeenCalledTimes(2);
            revoke('id', true); await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
        });
        it('manual hover has no automatic policy and preserves its existing application shell behavior', async () => {
            const {owner, shell} = fixture(); const manual = runtime.realCore!.resolve(owner)!;
            expect(manual.applicationShellPolicyId).toBeUndefined();
            shell.id = 'different-app';
            await translateTarget(manual, 'bilingual', false); await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
            expect(getTranslationState(owner)?.applicationShellPolicyId).toBeUndefined();
            shell.id = 'another-manual-app'; await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        });
        it('failed automatic retry cannot lose policy and dispatch after shell protection changed', async () => {
            const {owner, revoke} = fixture(); runtime.requests.mockRejectedValueOnce(new Error('Temporary provider failure'));
            autoTranslateEnglishPage(); await finishScheduledWork();
            expect(getTranslationState(owner)).toMatchObject({phase: 'error', applicationShellPolicyId: 'mastodon'});
            expect(runtime.retryCallbacks).toHaveLength(1);
            revoke('translate', false); runtime.retryCallbacks[0]!(); await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
            expect(getTranslationState(owner)).toBeUndefined();
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        });
        it.each(['id', 'translate', 'move'])('single-text rendering restores original slots when %s revokes policy', async change => {
            const {owner, revoke} = fixture(); runtime.config.display = 0;
            autoTranslateEnglishPage(); await finishScheduledWork();
            expect(singleTranslationText(owner)).toContain('译:');
            expect(getTranslationState(owner)?.applicationShellPolicyId).toBe('mastodon');
            revoke(change, true); await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-single-slot')).toBeNull();
            expect(owner.textContent).toBe('A public sentence owned by the current application shell.');
            expect(getTranslationState(owner)).toBeUndefined();
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        });
        it.each(['id', 'translate', 'move', 'disabled', 'override'])('invalidates unchanged completion evidence after %s without relying on observer delivery', async change => {
            const {owner, revoke} = fixture(); owner.textContent = 'Spec';
            runtime.requests.mockImplementation(async origins => [...origins]);
            autoTranslateEnglishPage(); const sessionId = getFullPageTranslationFrameState().sessionId!;
            await finishScheduledWork();
            expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('available');
            revoke(change, false);
            expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        });
    });

    // 站点属性变化复用真实候选和规则，验证边界清理与异步提交。
    // The source contract is a 500ms attribute debounce and a separate 50ms discovery flush.
    function attributeBoundaryFixture(attributeName: 'class' | 'style') {
        replaceGlobal('performance', {now: () => Date.now()});
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<aside id="flag"></aside><main>' +
            '<p id="excluded">This published paragraph has a conditional site boundary.</p>' +
            '<p id="neighbor">This neighboring paragraph remains in the site boundary.</p></main>';
        const flag = document.querySelector<HTMLElement>('#flag')!;
        const excluded = document.querySelector<HTMLElement>('#excluded')!;
        const neighbor = document.querySelector<HTMLElement>('#neighbor')!;
        [excluded, neighbor].forEach(element => setLayoutBox(element, 600, 60));
        const selector = attributeName === 'class'
            ? 'body:has(#flag.blocked) #excluded'
            : 'body:has(#flag[style="display: block;"]) #excluded';
        const core = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: compileSiteRulePack({
            version: 1, rules: [{id: 'private-boundary', name: 'Private boundary',
                match: {hosts: ['example.com']}, mode: 'augment', exclude: [selector]}],
        })});
        runtime.realCore = core;
        expect(core.adapters[0]!.observedAttributes).toBeNull();
        const exclude = () => {
            flag.setAttribute(attributeName, attributeName === 'class' ? 'blocked' : 'display: block;');
            TestMutationObserver.instances.at(-1)!.emit([{type: 'attributes', target: flag, attributeName,
                oldValue: null, addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
        };
        return {core, flag, excluded, neighbor, exclude};
    }

    it('keeps an X video author protected across player-icon removal and an unrelated rescan', async () => {
        replaceGlobal('performance', {now: () => Date.now()});
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        runtime.realTextExtraction = true;
        runtime.realSourceSnapshots = true;
        document.body.innerHTML = `<main><article><div><video></video><div data-slot="xds-context-menu-trigger">
            <button id="play"><svg data-icon="icon-player-play"></svg></button>
            <span><span><div class="x-avatar"><img alt="@someone"></div></span>
            <div><span><div id="author" class="text-white line-clamp-1">Author name must stay original</div></span></div></span>
            <p id="subtitle">A video subtitle remains translatable.</p>
        </div></div></article></main>`;
        const author = document.querySelector<HTMLElement>('#author')!;
        const subtitle = document.querySelector<HTMLElement>('#subtitle')!;
        const playerButton = document.querySelector<HTMLElement>('#play')!;
        [author, subtitle].forEach(element => setLayoutBox(element, 300, 40));
        const xRule = builtinSiteRulePack.rules.find(rule => rule.id === 'x')!;
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://x.com/someone/status/123'),
            adapters: compileSiteRulePack({version: 1, rules: [xRule]})});
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(subtitle.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        expect(runtime.realCore.shouldStayOriginal(author)).toBe(true);
        const observer = TestMutationObserver.instances.find(instance => instance.observed.has(document.documentElement))!;
        const icon = playerButton.firstElementChild!;
        icon.remove();
        observer.emitRegistered([{type: 'childList', target: playerButton, addedNodes: [], removedNodes: [icon]} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(runtime.realCore.shouldStayOriginal(author)).toBe(true);
        playerButton.setAttribute('data-unrelated-fixture', 'changed');
        observer.emitRegistered([{type: 'attributes', target: playerButton, attributeName: 'data-unrelated-fixture', oldValue: null,
            addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(runtime.requests.mock.calls.flatMap(([sources]) => [...sources])).not.toContain('Author name must stay original');
        expect(author.textContent).toBe('Author name must stay original');
        expect(author.querySelector('.fluent-read-bilingual-content')).toBeNull();
        expect(subtitle.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
    });

    it('keeps a dynamically inserted Microsoft Learn code language label original', async () => {
        replaceGlobal('performance', {now: () => Date.now()});
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        runtime.realTextExtraction = true;
        runtime.realSourceSnapshots = true;
        document.body.innerHTML = '<main><article id="article"><p id="intro">An introduction to the sample request.</p></article></main>';
        const article = document.querySelector<HTMLElement>('#article')!;
        const intro = document.querySelector<HTMLElement>('#intro')!;
        setLayoutBox(intro, 300, 40);
        runtime.realCore = new TranslationCandidateCore({
            url: new URL('https://learn.microsoft.com/en-us/azure/ai-services/translator/text-translation/reference/v3/translate'),
            adapters: composeSiteAdapters(builtinSiteRulePack, normalizeSiteAdaptationSettings(undefined)),
        });
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(intro.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        const header = document.createElement('div');
        header.setAttribute('data-code-block-header', '');
        header.innerHTML = '<span id="language" class="code-block-header-language">JSON</span><span id="caption">Readable code example.</span>';
        article.append(header);
        const language = header.querySelector<HTMLElement>('#language')!;
        const caption = header.querySelector<HTMLElement>('#caption')!;
        [header, language, caption].forEach(element => setLayoutBox(element, 300, 40));
        const observer = TestMutationObserver.instances.find(instance => instance.observed.has(document.documentElement))!;
        observer.emitRegistered([{type: 'childList', target: article, addedNodes: [header], removedNodes: []} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(runtime.realCore!.shouldStayOriginal(language)).toBe(true);
        expect(language.textContent).toBe('JSON');
        expect(language.querySelector('.fluent-read-bilingual-content')).toBeNull();
        expect(runtime.requests.mock.calls.flatMap(([items]) => [...items]).some(item => item.includes('JSON'))).toBe(false);
        expect(runtime.requests.mock.calls.flatMap(([items]) => [...items])).toContain('Readable code example.');
        expect(header.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
    });

    describe('Microsoft Learn parameter table protection transitions in a full-page session', () => {
        function fixture() {
            replaceGlobal('performance', {now: () => Date.now()});
            runtime.config.display = 1;
            runtime.config.fullPageTranslationMode = 'all';
            runtime.realTextExtraction = true;
            runtime.realSourceSnapshots = true;
            document.body.innerHTML = `<main><article><table id="table" aria-label="Response status codes">
                <thead><tr><th>Query parameter</th><th>Description</th></tr></thead><tbody><tr>
                <td id="parameter">api-version</td><td id="description">Required parameter for the selected version.</td>
                </tr></tbody></table></article></main>`;
            const table = document.querySelector<HTMLElement>('#table')!;
            const parameter = document.querySelector<HTMLElement>('#parameter')!;
            const description = document.querySelector<HTMLElement>('#description')!;
            [parameter, description].forEach(element => setLayoutBox(element, 300, 40));
            runtime.realCore = new TranslationCandidateCore({
                url: new URL('https://learn.microsoft.com/en-us/azure/ai-services/translator/text-translation/reference/v3/translate'),
                adapters: composeSiteAdapters(builtinSiteRulePack, normalizeSiteAdaptationSettings(undefined)),
            });
            const setLabel = (label: string | null, oldValue: string) => {
                if (label === null) table.removeAttribute('aria-label');
                else table.setAttribute('aria-label', label);
                TestMutationObserver.instances.find(observer => observer.observed.has(document.documentElement))!.emitRegistered([
                    {type: 'attributes', target: table, attributeName: 'aria-label', oldValue,
                        addedNodes: [], removedNodes: []} as unknown as MutationRecord,
                ]);
            };
            return {parameter, description, setLabel};
        }

        it('restores an already translated parameter and rediscovers it after the table loses parameter semantics', async () => {
            const {parameter, description, setLabel} = fixture();
            autoTranslateEnglishPage();
            await finishScheduledWork();
            expect(parameter.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
            expect(description.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
            setLabel('Required parameters', 'Response status codes');
            await finishScheduledWork();
            expect(runtime.realCore!.shouldStayOriginal(parameter)).toBe(true);
            expect(parameter.querySelector('.fluent-read-bilingual-content')).toBeNull();
            expect(getTranslationState(parameter)).toBeUndefined();
            expect(description.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
            setLabel(null, 'Required parameters');
            await finishScheduledWork();
            expect(runtime.realCore!.shouldStayOriginal(parameter)).toBe(false);
            expect(parameter.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
            expect(description.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        });

        it('does not insert a late result after a loading parameter becomes protected', async () => {
            const {parameter, description, setLabel} = fixture();
            const pending = deferred<string[]>();
            runtime.requests.mockImplementation(origins => origins.some(origin => origin.includes('api-version'))
                ? pending.promise : Promise.resolve(origins.map(origin => `译:${origin}`)));
            autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(250);
            const loading = getTranslationState(parameter)!;
            expect(loading.phase).toBe('loading');
            expect(description.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
            setLabel('Required parameters', 'Response status codes');
            await finishScheduledWork();
            expect(loading.controller.signal.aborted).toBe(true);
            expect(getTranslationState(parameter)).toBeUndefined();
            pending.resolve(['迟到的译文']);
            await finishScheduledWork();
            expect(parameter.querySelector('.fluent-read-bilingual-content')).toBeNull();
            expect(parameter.textContent).toBe('api-version');
            expect(description.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        });
    });

    describe('X video label protection transitions in a full-page session', () => {
        function fixture(kind: 'gif' | 'author', protectedInitially: boolean) {
            replaceGlobal('performance', {now: () => Date.now()});
            runtime.config.display = 1;
            runtime.config.fullPageTranslationMode = 'all';
            runtime.realTextExtraction = true;
            runtime.realSourceSnapshots = true;
            const author = `<span><span><div class="x-avatar"><img id="avatar" ${protectedInitially ? 'alt="@author"' : ''}></div></span>
                <div><span><div id="owner" class="text-white line-clamp-1">A video author name</div></span></div></span>`;
            const gif = `<div id="image-parent">${protectedInitially ? '<img id="thumbnail" src="https://pbs.twimg.com/tweet_video_thumb/test">' : ''}</div>
                <div id="owner" class="bg-black-80 text-on-color text-subtext3 font-bold">GIF</div>`;
            document.body.innerHTML = `<main><article><div id="player">
                <video id="video" src="https://video.twimg.com/tweet_video/test.mp4"></video>
                <div id="overlay" data-slot="xds-context-menu-trigger">${kind === 'gif' ? gif : author}</div>
                </div><p id="neighbor">A nearby article paragraph remains translatable.</p></article></main>`;
            const owner = document.querySelector<HTMLElement>('#owner')!;
            const neighbor = document.querySelector<HTMLElement>('#neighbor')!;
            [owner, neighbor].forEach(element => setLayoutBox(element, 300, 40));
            runtime.realCore = new TranslationCandidateCore({url: new URL('https://x.com/someone/status/123'),
                adapters: composeSiteAdapters(builtinSiteRulePack, normalizeSiteAdaptationSettings(undefined))});
            return {owner, neighbor};
        }

        it.each(['gif', 'author'] as const)('restores a translated %s when the missing identity arrives', async kind => {
            const {owner, neighbor} = fixture(kind, false);
            autoTranslateEnglishPage();
            await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
            const observer = TestMutationObserver.instances.find(instance => instance.observed.has(document.documentElement))!;
            if (kind === 'gif') {
                const video = document.querySelector<HTMLElement>('#video')!;
                video.setAttribute('poster', 'https://pbs.twimg.com/tweet_video_thumb/test');
                observer.emitRegistered([{type: 'attributes', target: video, attributeName: 'poster', oldValue: null,
                    addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
            } else {
                const avatar = document.querySelector<HTMLElement>('#avatar')!;
                avatar.setAttribute('alt', '@author');
                observer.emitRegistered([{type: 'attributes', target: avatar, attributeName: 'alt', oldValue: null,
                    addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
            }
            await finishScheduledWork();
            expect(runtime.realCore!.shouldStayOriginal(owner)).toBe(true);
            expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
            expect(getTranslationState(owner)).toBeUndefined();
            expect(neighbor.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        });

        it.each(['gif', 'author'] as const)('restores and rediscovers %s as the direct video is inserted and removed', async kind => {
            const {owner} = fixture(kind, true);
            const video = document.querySelector<HTMLElement>('#video')!, player = video.parentElement!;
            video.remove();
            autoTranslateEnglishPage();
            await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
            const observer = TestMutationObserver.instances.find(instance => instance.observed.has(document.documentElement))!;
            player.prepend(video);
            observer.emitRegistered([{type: 'childList', target: player, addedNodes: [video], removedNodes: []} as unknown as MutationRecord]);
            await finishScheduledWork();
            expect(runtime.realCore!.shouldStayOriginal(owner)).toBe(true);
            expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
            video.remove();
            observer.emitRegistered([{type: 'childList', target: player, addedNodes: [], removedNodes: [video]} as unknown as MutationRecord]);
            await finishScheduledWork();
            expect(runtime.realCore!.shouldStayOriginal(owner)).toBe(false);
            expect(owner.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        });

        it.each(['gif', 'author'] as const)('restores a translated %s after an identity sibling is inserted', async kind => {
            const {owner} = fixture(kind, false);
            const parent = document.querySelector<HTMLElement>(kind === 'gif' ? '#image-parent' : '.x-avatar')!;
            parent.replaceChildren();
            autoTranslateEnglishPage();
            await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
            const observer = TestMutationObserver.instances.find(instance => instance.observed.has(document.documentElement))!;
            const image = document.createElement('img');
            if (kind === 'gif') image.setAttribute('src', 'https://pbs.twimg.com/tweet_video_thumb/test');
            else image.setAttribute('alt', '@author');
            parent.append(image);
            observer.emitRegistered([{type: 'childList', target: parent, addedNodes: [image], removedNodes: []} as unknown as MutationRecord]);
            await finishScheduledWork();
            expect(runtime.realCore!.shouldStayOriginal(owner)).toBe(true);
            expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
            expect(getTranslationState(owner)).toBeUndefined();
        });

        it('restores and rediscovers a GIF label after native text changes', async () => {
            const {owner} = fixture('gif', true);
            const text = owner.firstChild as Text;
            text.data = 'LIVE';
            autoTranslateEnglishPage();
            await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
            const observer = TestMutationObserver.instances.find(instance => instance.observed.has(document.documentElement))!;
            text.data = 'GIF';
            observer.emitRegistered([{type: 'characterData', target: text, oldValue: 'LIVE', addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
            await finishScheduledWork();
            expect(runtime.realCore!.shouldStayOriginal(owner)).toBe(true);
            expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
            text.data = 'LIVE';
            observer.emitRegistered([{type: 'characterData', target: text, oldValue: 'GIF', addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
            await finishScheduledWork();
            expect(runtime.realCore!.shouldStayOriginal(owner)).toBe(false);
            expect(owner.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        });

        it.each(['gif', 'author'] as const)('rediscovers the now-unprotected %s after its sibling identity child is removed', async kind => {
            const {owner} = fixture(kind, true);
            autoTranslateEnglishPage();
            await finishScheduledWork();
            expect(runtime.realCore!.shouldStayOriginal(owner)).toBe(true);
            expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
            const identity = document.querySelector<HTMLElement>(kind === 'gif' ? '#thumbnail' : '#avatar')!;
            const parent = identity.parentElement!;
            const observer = TestMutationObserver.instances.find(instance => instance.observed.has(document.documentElement))!;
            identity.remove();
            observer.emitRegistered([{type: 'childList', target: parent, addedNodes: [], removedNodes: [identity]} as unknown as MutationRecord]);
            await finishScheduledWork();
            expect(runtime.realCore!.shouldStayOriginal(owner)).toBe(false);
            expect(owner.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        });

        it('coalesces same-overlay identity removals and discovers each newly eligible label once', async () => {
            const {owner: author, neighbor} = fixture('author', true);
            const overlay = document.querySelector<HTMLElement>('#overlay')!;
            const media = document.createElement('div');
            media.innerHTML = '<div id="image-parent"><img id="thumbnail" src="https://pbs.twimg.com/tweet_video_thumb/test"></div>' +
                '<div id="gif" class="bg-black-80 text-on-color text-subtext3 font-bold">GIF</div>';
            overlay.appendChild(media);
            const gif = media.querySelector<HTMLElement>('#gif')!;
            setLayoutBox(gif, 300, 40);
            autoTranslateEnglishPage();
            await finishScheduledWork();
            expect(runtime.realCore!.shouldStayOriginal(author)).toBe(true);
            expect(runtime.realCore!.shouldStayOriginal(gif)).toBe(true);
            const discover = vi.spyOn(runtime.realCore!, 'discoverSteps');
            const before = runtime.requests.mock.calls.flatMap(([sources]) => [...sources]);
            const avatar = document.querySelector<HTMLElement>('#avatar')!;
            const thumbnail = document.querySelector<HTMLElement>('#thumbnail')!;
            const avatarParent = avatar.parentElement!, imageParent = thumbnail.parentElement!;
            const observer = TestMutationObserver.instances.find(instance => instance.observed.has(document.documentElement))!;
            avatar.remove(); thumbnail.remove();
            observer.emitRegistered([
                {type: 'childList', target: avatarParent, addedNodes: [], removedNodes: [avatar]},
                {type: 'childList', target: imageParent, addedNodes: [], removedNodes: [thumbnail]},
            ] as unknown as MutationRecord[]);
            await finishScheduledWork();
            const after = runtime.requests.mock.calls.flatMap(([sources]) => [...sources]).slice(before.length);
            expect(discover.mock.calls.filter(([root]) => root === overlay)).toHaveLength(1);
            expect(after.filter(source => source === 'A video author name')).toHaveLength(1);
            expect(after.filter(source => source === 'GIF')).toHaveLength(1);
            expect(author.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
            expect(gif.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
            expect(neighbor.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        });
    });

    it(
        'ordinary class does not inspect all owners synchronously; timer removes excluded owner',
        async () => {
            const {core, excluded, neighbor, exclude} = attributeBoundaryFixture('class');
            autoTranslateEnglishPage();
            await finishScheduledWork();
            const previous = getTranslationState(excluded)!;
            const neighborState = getTranslationState(neighbor)!;
            expect(previous).toMatchObject({phase: 'translated', syntheticSegment: false});
            expect(previous.allowTopLevelApplicationShell).not.toBe(true);
            expect(runtime.requests).toHaveBeenCalledTimes(2);
            const inspect = vi.spyOn(core, 'inspect'); // Call-through: retain the real boundary result/signature.
            try {
                exclude();
                expect(inspect, 'ordinary wide attribute callback must defer broad candidate inspection').not.toHaveBeenCalled();
                expect(getTranslationState(excluded)).toBe(previous);
                // Time follows the existing contract, not a count of Promise checkpoints.
                await vi.advanceTimersByTimeAsync(500);
                expect(previous.controller.signal.aborted).toBe(true);
                expect(getTranslationState(excluded)).toBeUndefined();
                expect(excluded.querySelector('[data-fr-translation-owned="true"]')).toBeNull();
                expect(excluded.textContent).toBe('This published paragraph has a conditional site boundary.');
                expect(inspect.mock.calls.some(([element]) => element === excluded)).toBe(true);
                expect(getTranslationState(neighbor)).toBe(neighborState);
                expect(runtime.requests).toHaveBeenCalledTimes(2);
            } finally {inspect.mockRestore();}
        },
    );

    it('site true then nonSite false reschedule retains boundary validation before the loading early return', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<main><i id="flag"></i>' +
            '<p id="excluded">This published paragraph has a conditional site boundary.</p></main>';
        const flag = document.querySelector<HTMLElement>('#flag')!;
        const excluded = document.querySelector<HTMLElement>('#excluded')!;
        setLayoutBox(excluded, 600, 60);
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: compileSiteRulePack({
            version: 1, rules: [{id: 'class-only-boundary', name: 'Class only boundary',
                match: {hosts: ['example.com']}, mode: 'augment', exclude: ['#flag.blocked + #excluded']}],
        })});
        expect(runtime.realCore.adapters[0]!.observedAttributes).toEqual(expect.arrayContaining(['class']));
        expect(runtime.realCore.adapters[0]!.observedAttributes).not.toContain('style');
        const pending = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(pending.promise);
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(51);
        await waitForRequestCount(1);
        const previous = getTranslationState(excluded)!;
        expect(previous.phase).toBe('loading');
        try {
            flag.className = 'blocked';
            TestMutationObserver.instances.at(-1)!.emit([{type: 'attributes', target: flag, attributeName: 'class',
                oldValue: null, addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
            expect(previous.controller.signal.aborted).toBe(false);
            await vi.advanceTimersByTimeAsync(100);
            const oldStyle = excluded.getAttribute('style');
            excluded.setAttribute('style', 'opacity: 0.9;');
            TestMutationObserver.instances.at(-1)!.emit([{type: 'attributes', target: excluded, attributeName: 'style',
                oldValue: oldStyle, addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
            // Layout remains trailing, but scope invalidation must occur at the first boundary deadline.
            await vi.advanceTimersByTimeAsync(399);
            expect(previous.controller.signal.aborted).toBe(false);
            expect(getTranslationState(excluded)).toBe(previous);
            await vi.advanceTimersByTimeAsync(1);
            expect(previous.controller.signal.aborted).toBe(true);
            expect(getTranslationState(excluded)).toBeUndefined();
            expect(excluded.querySelector('[data-fr-translation-owned="true"]')).toBeNull();
        } finally {
            pending.resolve(['A late fixture result must stay outside the boundary.']);
            await finishScheduledWork();
        }
        expect(excluded.querySelector('.fluent-read-bilingual-content')).toBeNull();
        expect(excluded.textContent).toBe('This published paragraph has a conditional site boundary.');
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it('nonSite style reevaluation preserves a hover owner without additional scope inspection', async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="owner">A hover translation must survive ordinary layout jitter.</p>';
        const owner = document.querySelector<HTMLElement>('#owner')!;
        setLayoutBox(owner, 600, 60);
        const core = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: []});
        runtime.realCore = core;
        translateBilingualFixture(owner, false);
        await finishScheduledWork();
        const previous = getTranslationState(owner)!;
        expect(previous.phase).toBe('translated');
        runtime.config.translationScope = 'all';
        runtime.config.fullPageTranslationMode = 'all';
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(getTranslationState(owner)).toBe(previous);
        const inspect = vi.spyOn(core, 'inspect');
        try {
            const oldStyle = owner.getAttribute('style');
            owner.setAttribute('style', 'opacity: 0.9;');
            TestMutationObserver.instances.at(-1)!.emit([{type: 'attributes', target: owner, attributeName: 'style',
                oldValue: oldStyle, addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
            expect(inspect).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(500);
            expect(inspect, 'nonSite timer must keep the original source/artifact checks without a new scope inspection').not.toHaveBeenCalled();
            expect(getTranslationState(owner)).toBe(previous);
            expect(previous.controller.signal.aborted).toBe(false);
            expect(owner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        } finally {inspect.mockRestore();}
    });

    it('a provider result inside the 50ms discovery window cannot commit after scope exclusion', async () => {
        const {excluded, neighbor, exclude} = attributeBoundaryFixture('class');
        const pending = deferred<string[]>();
        runtime.requests.mockImplementation(origins => origins.some(origin => origin.includes('conditional site boundary'))
            ? pending.promise : Promise.resolve(origins.map(origin => `译:${origin}`)));
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(51);
        await waitForRequestCount(2);
        const previous = getTranslationState(excluded)!;
        expect(previous.phase).toBe('loading');
        try {
            exclude();
            pending.resolve(['This provider result must never cross the new site boundary.']);
            // Drain provider completion and its existing zero-delay render task, before the 50ms rescan.
            await vi.advanceTimersByTimeAsync(1);
            expect(excluded.querySelector('.fluent-read-bilingual-content')).toBeNull();
            expect(runtime.renderOptions, 'no excluded owner render was invoked').toHaveLength(1);
            expect(previous.controller.signal.aborted).toBe(true);
            expect(getTranslationState(excluded)).toBeUndefined();
        } finally {
            pending.resolve(['Fixture cleanup']);
            await finishScheduledWork();
        }
        expect(getTranslationState(neighbor)?.phase).toBe('translated');
        expect(excluded.textContent).toBe('This published paragraph has a conditional site boundary.');
        expect(runtime.requests).toHaveBeenCalledTimes(2);
    });

    it('a synthetic owner still rejects a non-class site boundary change in the observer callback', async () => {
        replaceGlobal('performance', {now: () => Date.now()});
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<aside id="guard"><i id="flag"></i></aside>' +
            '<div id="mixed">Readable inline prefix <strong>with emphasized prose.</strong>' +
            '<p id="neighbor">A separate paragraph remains readable.</p></div>';
        const host = document.querySelector<HTMLElement>('#mixed')!;
        const flag = document.querySelector<HTMLElement>('#flag')!;
        const neighbor = document.querySelector<HTMLElement>('#neighbor')!;
        [host, neighbor].forEach(element => setLayoutBox(element, 600, 100));
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: compileSiteRulePack({
            version: 1, rules: [{id: 'synthetic-protection', name: 'Synthetic protection',
                match: {hosts: ['example.com']}, mode: 'augment',
                protect: ['#guard:has([data-block="yes"]) + #mixed']}],
        })});
        expect(runtime.realCore.adapters[0]!.observedAttributes).toBeNull();
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const segment = host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        const previous = getTranslationState(segment)!;
        expect(previous).toMatchObject({phase: 'translated', syntheticSegment: true});
        const requestsBefore = runtime.requests.mock.calls.length;
        flag.setAttribute('data-block', 'yes');
        TestMutationObserver.instances.at(-1)!.emit([{type: 'attributes', target: flag, attributeName: 'data-block',
            oldValue: null, addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
        expect(previous.controller.signal.aborted).toBe(true);
        expect(getTranslationState(segment)).toBeUndefined();
        expect(segment.isConnected).toBe(false);
        await finishScheduledWork();
        expect(host.querySelector('[data-fr-translation-owned="true"]')).toBeNull();
        expect(host.textContent).toBe('Readable inline prefix with emphasized prose.A separate paragraph remains readable.');
        expect(runtime.requests).toHaveBeenCalledTimes(requestsBefore);
    });

    it('自有译文 mutation 风暴不反复遍历等待视口的候选，宿主删除仍会清理', async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="visible">A visible paragraph.</p>' +
            Array.from({length: 200}, (_, index) => `<p id="waiting-${index}">Waiting paragraph ${index}.</p>`).join('');
        const visible = document.querySelector<HTMLElement>('#visible')!;
        const waiting = Array.from(document.querySelectorAll<HTMLElement>('p[id^="waiting-"]'));
        setLayoutBox(visible, 600, 60);
        waiting.forEach(element => setLayoutBox(element, 600, 60));
        runtime.candidates = [visible, ...waiting].map(element => ({element, kind: 'content', reason: 'ownership-storm'}));
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(visible, true);
        await finishScheduledWork();
        const wrapper = visible.querySelector<HTMLElement>('.fluent-read-bilingual-content')!;
        const connectedReads = vi.fn(() => true);
        waiting.forEach(element => Object.defineProperty(element, 'isConnected', {configurable: true, get: connectedReads}));
        const observer = TestMutationObserver.instances[0]!;
        const ownRecord = {type: 'childList', target: visible, addedNodes: [wrapper], removedNodes: []} as unknown as MutationRecord;
        for (let round = 0; round < 20; round += 1) {
            observer.emit(Array.from({length: 100}, () => ownRecord));
            await vi.advanceTimersByTimeAsync(16);
        }
        expect(connectedReads.mock.calls.length).toBe(0);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(getTranslationState(visible)?.bilingualContent).toBe(wrapper);
        expect(visible.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);

        const removed = waiting[0];
        Object.defineProperty(removed, 'isConnected', {configurable: true, value: false});
        removed.remove();
        observer.emit([{type: 'childList', target: document.body, addedNodes: [], removedNodes: [removed]} as unknown as MutationRecord]);
        await vi.advanceTimersByTimeAsync(20);
        expect(connectedReads).toHaveBeenCalled();
        expect(TestIntersectionObserver.instances[0]!.observed.has(removed)).toBe(false);
    });

    it('同批重复宿主属性变更只安排一次目标复验，保留译文并仍处理下一批变化', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<p>A paragraph that must remain stable during host layout updates.</p>';
        const paragraph = document.querySelector<HTMLElement>('p')!;
        setLayoutBox(paragraph, 600, 60);
        runtime.candidates = [{element: paragraph, kind: 'content', reason: 'attribute-storm'}];
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const wrapper = paragraph.querySelector<HTMLElement>('.fluent-read-bilingual-content')!;
        const timer = vi.spyOn(window, 'setTimeout');
        const observer = TestMutationObserver.instances[0]!;
        for (let batch = 0; batch < 3; batch += 1) {
            const oldValue = document.body.className;
            document.body.className = `host-theme-${batch}`;
            timer.mockClear();
            observer.emit(Array.from({length: 1000}, () => ({
                type: 'attributes', target: document.body, attributeName: 'class', oldValue,
                addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord)));
            expect(timer.mock.calls.length).toBe(1);
            await vi.advanceTimersByTimeAsync(600);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            expect(getTranslationState(paragraph)?.bilingualContent).toBe(wrapper);
        }
        timer.mockRestore();
    });

    it('全属性关系规则的 80 个兄弟 class/style 变化只为 120 个 owner 各排一次复验', async () => {
        replaceGlobal('performance', {now: () => Date.now()});
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<aside>' + Array.from({length: 80}, (_, index) => `<i id="flag-${index}"></i>`).join('') +
            '</aside><main>' + Array.from({length: 120}, (_, index) => `<p>Stable translated paragraph ${index}.</p>`).join('') + '</main>';
        const owners = Array.from(document.querySelectorAll<HTMLElement>('p'));
        const flags = Array.from(document.querySelectorAll<HTMLElement>('i'));
        owners.forEach(element => setLayoutBox(element, 600, 60));
        runtime.adapters = [{id: 'related-full-attribute-fixture', matches: () => true,
            decide: () => ({kind: 'pass'}), observedAttributes: null}];
        runtime.candidates = owners.map(element => ({element, kind: 'content', reason: 'wide-attribute-storm'}));
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const states = owners.map(getTranslationState);
        expect(states.every(state => state?.phase === 'translated')).toBe(true);
        expect(runtime.requests).toHaveBeenCalledTimes(owners.length);
        const records = flags.map((target, index) => {
            const attributeName = index % 2 ? 'class' : 'style';
            target.setAttribute(attributeName, index % 2 ? 'host-theme' : 'opacity: 0.9;');
            return {type: 'attributes', target, attributeName, oldValue: null,
                addedNodes: [], removedNodes: []} as unknown as MutationRecord;
        });
        const timer = vi.spyOn(window, 'setTimeout');
        const clearTimer = vi.spyOn(window, 'clearTimeout');
        const originalFrom = Array.from;
        let ownerSetCopies = 0;
        const copy = vi.spyOn(Array, 'from').mockImplementation((...args: Parameters<typeof Array.from>) => {
            const input = args[0];
            if (input instanceof Set && input.size === owners.length && input.has(owners[0])) ownerSetCopies += 1;
            return Reflect.apply(originalFrom, Array, args);
        });
        try {
            TestMutationObserver.instances[0]!.emit(records);
            expect({
                ownerSetCopies,
                trailingAndBoundaryTimers: timer.mock.calls.filter(([, delay]) => delay === 500).length,
                clearedTimers: clearTimer.mock.calls.length,
            }).toEqual({ownerSetCopies: 0, trailingAndBoundaryTimers: 240, clearedTimers: 0});
            expect(owners.map(getTranslationState)).toEqual(states);
        } finally {
            timer.mockRestore(); clearTimer.mockRestore(); copy.mockRestore();
        }
        await finishScheduledWork();
        expect(owners.map(getTranslationState)).toEqual(states);
        expect(runtime.requests).toHaveBeenCalledTimes(owners.length);
        expect(owners.every(owner => owner.querySelectorAll('.fluent-read-bilingual-content').length === 1)).toBe(true);
    });

    it('同批关系 class 与局部 style 合并时保留首次边界 timer', async () => {
        replaceGlobal('performance', {now: () => Date.now()});
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<p>A translated owner with both site and local attribute changes.</p>';
        const owner = document.querySelector<HTMLElement>('p')!;
        setLayoutBox(owner, 600, 60);
        runtime.adapters = [{id: 'class-dependent-fixture', matches: () => true,
            decide: () => ({kind: 'pass'}), observedAttributes: ['class']}];
        runtime.candidates = [{element: owner, kind: 'content', reason: 'mixed-boundary-flags'}];
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const previous = getTranslationState(owner)!;
        document.body.className = 'host-theme';
        owner.setAttribute('style', 'opacity: 0.9;');
        const timer = vi.spyOn(window, 'setTimeout');
        const clear = vi.spyOn(window, 'clearTimeout');
        try {
            TestMutationObserver.instances[0]!.emit([
                {type: 'attributes', target: document.body, attributeName: 'class', oldValue: null,
                    addedNodes: [], removedNodes: []} as unknown as MutationRecord,
                {type: 'attributes', target: owner, attributeName: 'style', oldValue: null,
                    addedNodes: [], removedNodes: []} as unknown as MutationRecord,
            ]);
            expect(timer.mock.calls.filter(([, delay]) => delay === 500)).toHaveLength(2);
            expect(clear).not.toHaveBeenCalled();
        } finally { timer.mockRestore(); clear.mockRestore(); }
        await finishScheduledWork();
        expect(getTranslationState(owner)).toBe(previous);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it.each(['source', 'boundary', 'remove'] as const)('同批 class/style 排时遇到后续 %s 变更时不跨越旧 generation', async change => {
        replaceGlobal('performance', {now: () => Date.now()});
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<aside><i id="first"></i><i id="last"></i></aside>' +
            '<main><p id="changed">The original host paragraph.</p><p id="stable">A stable neighboring paragraph.</p></main>';
        const changed = document.querySelector<HTMLElement>('#changed')!;
        const stable = document.querySelector<HTMLElement>('#stable')!;
        const first = document.querySelector<HTMLElement>('#first')!;
        const last = document.querySelector<HTMLElement>('#last')!;
        [changed, stable].forEach(element => setLayoutBox(element, 600, 60));
        runtime.adapters = [{id: 'related-full-attribute-fixture', matches: () => true,
            decide: () => ({kind: 'pass'}), observedAttributes: null}];
        runtime.candidates = [changed, stable].map(element => ({element, kind: 'content', reason: 'mixed-mutation-order'}));
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const previous = getTranslationState(changed)!;
        const stableState = getTranslationState(stable)!;
        const firstRecord = {type: 'attributes', target: first, attributeName: 'class', oldValue: null,
            addedNodes: [], removedNodes: []} as unknown as MutationRecord;
        const lastRecord = {type: 'attributes', target: last, attributeName: 'style', oldValue: null,
            addedNodes: [], removedNodes: []} as unknown as MutationRecord;
        first.className = 'host-theme'; last.setAttribute('style', 'opacity: 0.9;');
        let changedRecord: MutationRecord;
        if (change === 'source') {
            const source = changed.firstChild!;
            source.textContent = 'The host published a different paragraph.';
            changedRecord = {type: 'characterData', target: source, oldValue: previous.sourceText,
                addedNodes: [], removedNodes: []} as unknown as MutationRecord;
        } else if (change === 'boundary') {
            changed.setAttribute('translate', 'no');
            changedRecord = {type: 'attributes', target: changed, attributeName: 'translate', oldValue: null,
                addedNodes: [], removedNodes: []} as unknown as MutationRecord;
        } else {
            changed.remove();
            changedRecord = {type: 'childList', target: document.querySelector('main')!,
                addedNodes: [], removedNodes: [changed]} as unknown as MutationRecord;
        }
        const timer = vi.spyOn(window, 'setTimeout');
        try {
            TestMutationObserver.instances[0]!.emit([firstRecord, changedRecord, lastRecord]);
            expect(previous.controller.signal.aborted).toBe(true);
            expect(getTranslationState(changed)).toBeUndefined();
            expect(getTranslationState(stable)).toBe(stableState);
            // 只有仍有效的邻居拥有一个 trailing timer 和一个首次边界 timer。
            expect(timer.mock.calls.filter(([, delay]) => delay === 500)).toHaveLength(2);
        } finally { timer.mockRestore(); }
        await finishScheduledWork();
        expect(getTranslationState(stable)).toBe(stableState);
        expect(stable.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        if (change === 'source') {
            expect(getTranslationState(changed)).not.toBe(previous);
            expect(changed.textContent).toContain('The host published a different paragraph.');
            expect(runtime.requests).toHaveBeenCalledTimes(3);
        } else {
            expect(getTranslationState(changed)).toBeUndefined();
            expect(runtime.requests).toHaveBeenCalledTimes(2);
        }
    });

    it.each([0, 1])('模式 %s 的连续计数更新停止重译，邻段稳定且新正文可恢复', async display => {
        runtime.config.display = display;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<main><p id="counter">Visitors: 100</p><p id="neighbor">A stable neighboring paragraph.</p></main>';
        const counter = document.querySelector<HTMLElement>('#counter')!;
        const neighbor = document.querySelector<HTMLElement>('#neighbor')!;
        [counter, neighbor].forEach(element => setLayoutBox(element, 600, 60));
        runtime.candidates = [counter, neighbor].map(element => ({element, kind: 'content', reason: 'dynamic-source-fixture'}));
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const neighborState = getTranslationState(neighbor);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        const observer = TestMutationObserver.instances[0]!;
        for (let value = 101; value <= 108; value++) {
            const source = getTranslationState(counter)?.singleTextSlotHosts?.[0]?.source ?? counter.firstChild!;
            const oldValue = source.nodeValue;
            source.nodeValue = `Visitors: ${value}`;
            observer.emit([{type: 'characterData', target: source, oldValue, addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
            await vi.advanceTimersByTimeAsync(500);
            expect(getTranslationState(counter)).toBeUndefined();
            expect(getTranslationState(neighbor)).toBe(neighborState);
            expect(runtime.requests).toHaveBeenCalledTimes(2);
        }
        await finishScheduledWork();
        expect(getTranslationState(counter)).toBeUndefined();
        expect(counter.textContent).toBe('Visitors: 108');
        const source = counter.firstChild!;
        source.nodeValue = 'A newly published article is ready.';
        observer.emit([{type: 'characterData', target: source, addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(3);
        expect(getTranslationState(counter)?.phase).toBe('translated');
        restoreOriginalContent();
        expect(counter.textContent).toBe('A newly published article is ready.');
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(getTranslationState(counter)?.phase).toBe('translated');
    });

    it('连续正文变化仅翻译最新稳定来源，恢复时取消尚未到期的重译', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<p id="changing">Processing the first section.</p>';
        const paragraph = document.querySelector<HTMLElement>('#changing')!;
        setLayoutBox(paragraph, 600, 60);
        runtime.candidates = [{element: paragraph, kind: 'content', reason: 'changing-source-fixture'}];
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const observer = TestMutationObserver.instances[0]!;
        for (let value = 1; value <= 6; value++) {
            paragraph.firstChild!.nodeValue = `Processing section number ${value}.`;
            observer.emit([{type: 'characterData', target: paragraph.firstChild!, addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
            await vi.advanceTimersByTimeAsync(300);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            expect(getTranslationState(paragraph)).toBeUndefined();
        }
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requests.mock.calls.at(-1)![0]).toEqual(['Processing section number 6.']);
        paragraph.firstChild!.nodeValue = 'A final pending source.';
        observer.emit([{type: 'characterData', target: paragraph.firstChild!, addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
        await vi.advanceTimersByTimeAsync(100);
        restoreOriginalContent();
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(paragraph.textContent).toBe('A final pending source.');
        expect(getTranslationState(paragraph)).toBeUndefined();
    });

    it('响应就绪后先处理宿主任务，恢复期间返回的译文不能覆盖新原文', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<p>The browser must allow a click before committing this translation.</p>';
        const paragraph = document.querySelector('p')!;
        setLayoutBox(paragraph, 600, 80);
        runtime.candidates = [{element: paragraph, kind: 'content', reason: 'paragraph'}];
        const pending = deferred<string[]>();
        runtime.requests.mockImplementation(() => pending.promise);
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        await waitForRequestCount(1);
        let hostTaskRan = false;
        window.setTimeout(() => {
            hostTaskRan = true;
            expect(paragraph.querySelector('.fluent-read-bilingual-content')).toBeNull();
            restoreOriginalContent();
            paragraph.textContent = 'Host updated the original after cancellation.';
        }, 0);
        pending.resolve(['浏览器保持响应。']);
        await finishScheduledWork();
        expect(hostTaskRan).toBe(true);
        expect(paragraph.textContent).toBe('Host updated the original after cancellation.');
        expect(paragraph.querySelector('.fluent-read-bilingual-content')).toBeNull();
        expect(getTranslationState(paragraph)).toBeUndefined();
        expect(isFullPageTranslationActive()).toBe(false);
    });

    function announcementFixture() {
        runtime.config.display = 1;
        document.body.innerHTML = '<main><p id="page">The original article should wait for the announcement.</p><p id="later">Another article paragraph remains queued.</p></main><section id="notice" role="dialog" aria-modal="true"><p id="announcement">Please read this important announcement before continuing.</p><button id="close">Close announcement</button></section>';
        replaceGlobal('innerWidth', 1000);
        replaceGlobal('innerHeight', 800);
        replaceGlobal('getComputedStyle', (element: HTMLElement) => ({
            display: element.hidden ? 'none' : element.style.display || 'block',
            visibility: 'visible', opacity: '1', position: 'static', zIndex: '0',
        }));
        const notice = document.querySelector<HTMLElement>('#notice')!;
        const announcement = document.querySelector<HTMLElement>('#announcement')!;
        const page = document.querySelector<HTMLElement>('#page')!;
        const later = document.querySelector<HTMLElement>('#later')!;
        for (const element of [notice, announcement, page, later]) {
            setLayoutBox(element, 600, 120);
            Object.defineProperty(element, 'getBoundingClientRect', {configurable: true,
                value: () => ({left: 200, top: 100, right: 800, bottom: 220, width: 600, height: 120})});
        }
        runtime.candidates = [page, later, announcement].map(element => ({element, kind: 'content', reason: 'announcement-case'}));
        const changeVisibility = (hidden: boolean) => {
            const oldValue = notice.getAttribute('hidden');
            notice.hidden = hidden;
            TestMutationObserver.instances[0]!.emit([{type: 'attributes', target: notice,
                attributeName: 'hidden', oldValue, addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
        };
        return {notice, announcement, page, later, changeVisibility};
    }

    it('弹窗内独立快捷方案失败不污染全文失败汇总或工具栏状态', async () => {
        const {announcement} = announcementFixture();
        runtime.config.fullPageTranslationMode = 'all';
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(getFullPageTranslationProgress()).toMatchObject({completed: 1, failed: 0});
        const candidate = {element: announcement, kind: 'content' as const, reason: 'independent-hover'};
        runtime.pointCandidate = candidate;
        runtime.requests.mockRejectedValueOnce(new Error('independent profile fails'));
        handleTranslation(20, 20, {profileId: 'foreign-profile', service: 'freeTranslation', model: 'foreign-model', targetLanguage: 'ja', displayMode: 'bilingual'});
        await finishScheduledWork();
        expect(getTranslationState(announcement)?.phase).toBe('error');
        expect(getFullPageTranslationProgress()).toMatchObject({failed: 0, retryable: 0});
        expect(getTranslationToolbarStatus()).toBe('idle');
    });

    it.each(['all', 'viewport'] as const)('公告优先 case：%s 模式仅请求公告，用户关闭后自动续译正文且可恢复再翻译', async (mode) => {
        const {notice, announcement, page, later, changeVisibility} = announcementFixture();
        runtime.config.fullPageTranslationMode = mode;
        const closeButton = notice.querySelector('button');
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests.mock.calls.flat(2)).toEqual(['Please read this important announcement before continuing.']);
        expect(announcement.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(page.querySelector('[data-fr-translation-owned]')).toBeNull();
        expect(getFullPageTranslationProgress()).toMatchObject({active: true, modalPhase: 'waiting', running: 0, queued: 0, deferred: 2});
        expect(notice.querySelector('button')).toBe(closeButton);
        changeVisibility(true);
        if (mode === 'viewport') {
            await finishScheduledWork();
            TestIntersectionObserver.instances[0]!.emit(page, true);
            TestIntersectionObserver.instances[0]!.emit(later, true);
        }
        await finishScheduledWork();
        expect(page.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(later.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(getFullPageTranslationProgress()).toMatchObject({modalPhase: 'none', deferred: 0});
        expect(runtime.requests).toHaveBeenCalledTimes(3);
        restoreOriginalContent();
        expect(document.querySelector('[data-fr-translation-owned]')).toBeNull();
        notice.hidden = false;
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(announcement.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(page.querySelector('.fluent-read-bilingual-content')).toBeNull();
    });

    it('公告请求在途关闭再打开时，旧结果不能写入重开后的公告或吞掉新的请求', async () => {
        const {announcement, page, changeVisibility} = announcementFixture();
        runtime.config.fullPageTranslationMode = 'all';
        const oldRequest = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(oldRequest.promise);
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(60);
        await waitForRequestCount(1);
        const oldState = getTranslationState(announcement)!;
        changeVisibility(true);
        await finishScheduledWork();
        expect(oldState.controller.signal.aborted).toBe(true);
        expect(page.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        changeVisibility(false);
        await finishScheduledWork();
        oldRequest.resolve(['迟到的旧公告结果']);
        await finishScheduledWork();
        expect(announcement.textContent).not.toContain('迟到的旧公告结果');
        expect(announcement.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(runtime.requests).toHaveBeenCalledTimes(4);
    });

    it('正文请求在途时弹出公告，释放并发槽优先公告并拒绝原正文迟到提交，关闭后正常续译', async () => {
        const {notice, page, later, announcement, changeVisibility} = announcementFixture();
        notice.hidden = true;
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.maxConcurrentTranslations = 1;
        const oldPage = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(oldPage.promise);
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(60);
        await waitForRequestCount(1);
        const pageState = getTranslationState(page)!;
        changeVisibility(false);
        await finishScheduledWork();
        expect(pageState.controller.signal.aborted).toBe(true);
        expect(announcement.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        expect(page.querySelector('[data-fr-translation-owned]')).toBeNull();
        expect(later.querySelector('[data-fr-translation-owned]')).toBeNull();
        oldPage.resolve(['迟到的正文结果']);
        await finishScheduledWork();
        expect(page.querySelector('.fluent-read-bilingual-content')).toBeNull();
        changeVisibility(true);
        await finishScheduledWork();
        expect(page.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(later.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        // 原文与配置未变时，关闭后的新 generation 可以复用已完成缓存；
        // 旧 generation 必须在公告打开期间始终无权写回正文。
        expect(getTranslationState(page)).not.toBe(pageState);
    });

    it('等待公告期间恢复原文会取消自动续译意图，关闭公告不能重新开启全文翻译', async () => {
        const {notice, page, changeVisibility} = announcementFixture();
        runtime.config.fullPageTranslationMode = 'all';
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const observer = TestMutationObserver.instances[0]!;
        restoreOriginalContent();
        changeVisibility(true);
        notice.dispatchEvent(new window.Event('close', {bubbles: true}));
        await finishScheduledWork();
        expect(observer.disconnect).toHaveBeenCalled();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(page.querySelector('[data-fr-translation-owned]')).toBeNull();
        expect(getFullPageTranslationProgress()).toMatchObject({active: false, modalPhase: 'none'});
    });

    it('公告翻译失败仍等待用户关闭，关闭后正文正常翻译，不因错误永久卡住', async () => {
        const {page, changeVisibility} = announcementFixture();
        runtime.config.fullPageTranslationMode = 'all';
        runtime.requests.mockRejectedValueOnce(new Error('announcement provider failed'));
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(getFullPageTranslationProgress()).toMatchObject({modalPhase: 'waiting'});
        expect(page.querySelector('[data-fr-translation-owned]')).toBeNull();
        changeVisibility(true);
        await finishScheduledWork();
        expect(page.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(runtime.requests).toHaveBeenCalledTimes(3);
    });

    it('非阻塞 dialog 不暂停正文，公告显示期间已提交正文保持原有译文节点', async () => {
        const {notice, page, announcement} = announcementFixture();
        notice.removeAttribute('aria-modal');
        runtime.config.fullPageTranslationMode = 'all';
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const wrapper = page.querySelector('.fluent-read-bilingual-content');
        expect(wrapper).not.toBeNull();
        notice.setAttribute('aria-modal', 'true');
        TestMutationObserver.instances[0]!.emit([{type: 'attributes', target: notice,
            attributeName: 'aria-modal', oldValue: null, addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(page.querySelector('.fluent-read-bilingual-content')).toBe(wrapper);
        expect(announcement.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(runtime.requests).toHaveBeenCalledTimes(3);
    });

    it('顶层公告被移除后先续译下一层，所有公告关闭才继续正文', async () => {
        const {notice, announcement, page} = announcementFixture();
        runtime.config.fullPageTranslationMode = 'all';
        const top = notice.cloneNode(true) as HTMLElement;
        top.id = 'top-notice';
        top.innerHTML = '<p>Read the top announcement first.</p>';
        top.style.zIndex = '99';
        Object.defineProperty(top, 'getBoundingClientRect', {value: () => ({left: 200, top: 100,
            right: 800, bottom: 300, width: 600, height: 200})});
        document.body.append(top);
        const topCopy = top.querySelector<HTMLElement>('p')!;
        runtime.candidates.push({element: topCopy, kind: 'content', reason: 'top-announcement'});
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests.mock.calls.flat(2)).toEqual(['Read the top announcement first.']);
        expect(announcement.querySelector('[data-fr-translation-owned]')).toBeNull();
        top.remove();
        TestMutationObserver.instances[0]!.emit([{type: 'childList', target: document.body,
            addedNodes: [], removedNodes: [top]} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(announcement.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(page.querySelector('[data-fr-translation-owned]')).toBeNull();
        notice.remove();
        TestMutationObserver.instances[0]!.emit([{type: 'childList', target: document.body,
            addedNodes: [], removedNodes: [notice]} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(page.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(runtime.requests).toHaveBeenCalledTimes(4);
    });

    it('公告尚在排队时关闭会移除旧公告任务，正文不会被失效候选占住', async () => {
        const {announcement, page, changeVisibility} = announcementFixture();
        runtime.config.fullPageTranslationMode = 'all';
        autoTranslateEnglishPage();
        vi.advanceTimersByTime(0);
        expect(runtime.requests).not.toHaveBeenCalled();
        changeVisibility(true);
        await finishScheduledWork();
        expect(announcement.querySelector('[data-fr-translation-owned]')).toBeNull();
        expect(page.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        expect(runtime.requests.mock.calls.flat(2)).not.toContain('Please read this important announcement before continuing.');
    });

    it('非模态内容在途升级为公告时保留公告本身的请求，只撤销后方正文', async () => {
        const {notice, announcement, changeVisibility} = announcementFixture();
        notice.removeAttribute('aria-modal');
        runtime.config.fullPageTranslationMode = 'all';
        const requests = [deferred<string[]>(), deferred<string[]>(), deferred<string[]>()];
        requests.forEach(request => runtime.requests.mockReturnValueOnce(request.promise));
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(60);
        await waitForRequestCount(3);
        const announcementState = getTranslationState(announcement)!;
        notice.setAttribute('aria-modal', 'true');
        TestMutationObserver.instances[0]!.emit([{type: 'attributes', target: notice, attributeName: 'aria-modal',
            oldValue: null, addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
        expect(getTranslationState(announcement)).toBe(announcementState);
        expect(announcementState.controller.signal.aborted).toBe(false);
        requests[2]!.resolve(['有效公告译文']);
        await finishScheduledWork();
        expect(announcement.querySelector('.fluent-read-bilingual-content')?.textContent).toBe('有效公告译文');
        changeVisibility(true);
        requests[0]!.resolve(['正文一']); requests[1]!.resolve(['正文二']);
        await finishScheduledWork();
    });

    it.each([false, true])('请求在途时公告从DOM移除（分槽=%s），立即释放旧owner并续译，迟到结果不重建已关闭公告', async (synthetic) => {
        // 冷却调度与虚拟计时器使用同一时钟，避免真实 performance 时间不推进而反复排队。
        replaceGlobal('performance', {now: () => Date.now()});
        const {notice, announcement, page} = announcementFixture();
        if (synthetic) runtime.candidates = runtime.candidates.map(candidate => candidate.element === announcement
            ? {...candidate, nodes: [announcement.firstChild!], reason: 'generic-inline-run'} : candidate);
        runtime.config.fullPageTranslationMode = 'all';
        const request = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(request.promise);
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(60);
        const owner = announcement.querySelector<HTMLElement>('[data-fr-translation-segment]') ?? announcement;
        const state = getTranslationState(owner)!;
        notice.remove();
        TestMutationObserver.instances[0]!.emit([{type: 'childList', target: document.body,
            addedNodes: [], removedNodes: [notice]} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(state.controller.signal.aborted).toBe(true);
        expect(page.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        request.resolve(['旧公告译文']);
        await finishScheduledWork();
        expect(notice.isConnected).toBe(false);
        expect(announcement.querySelector('.fluent-read-bilingual-content')).toBeNull();
    });

    it('嵌套原生公告在请求途中关闭，释放槽位给下层公告并撤销旧generation', async () => {
        const {notice, announcement, page} = announcementFixture();
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.maxConcurrentTranslations = 1;
        const top = document.createElement('dialog');
        top.open = true;
        top.innerHTML = '<p>Read this nested announcement first.</p>';
        const matches = top.matches.bind(top);
        vi.spyOn(top, 'matches').mockImplementation(selector => selector === ':modal' ? top.open : matches(selector));
        Object.defineProperty(top, 'getBoundingClientRect', {value: () => ({left: 200, top: 100,
            right: 800, bottom: 300, width: 600, height: 200})});
        notice.append(top);
        const copy = top.querySelector<HTMLElement>('p')!;
        runtime.candidates.push({element: copy, kind: 'content', reason: 'nested-announcement'});
        const request = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(request.promise);
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(60);
        const state = getTranslationState(copy)!;
        expect(state.phase).toBe('loading');
        top.open = false; top.hidden = true;
        TestMutationObserver.instances[0]!.emit([{type: 'attributes', target: top, attributeName: 'open',
            oldValue: '', addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(state.controller.signal.aborted).toBe(true);
        expect(announcement.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(page.querySelector('[data-fr-translation-owned]')).toBeNull();
        request.resolve(['已经关闭的顶层公告']);
        await finishScheduledWork();
        expect(copy.querySelector('[data-fr-translation-owned]')).toBeNull();
    });

    it("Issue 422 保存识别范围后保留当前会话，恢复再翻译采用新范围且独立保留视口加载", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p>Research paragraph.</p><nav><a href="/workflows">Workflows</a></nav>';
        const paragraph = document.querySelector<HTMLElement>('p')!;
        const link = document.querySelector<HTMLElement>('a')!;
        setLayoutBox(paragraph, 600, 90); setLayoutBox(link, 120, 30);
        runtime.candidates = [
            {element: paragraph, kind: 'content', reason: 'paragraph'},
            {element: link, kind: 'control', reason: 'menu', scope: 'all'},
        ];
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(paragraph, true);
        await finishScheduledWork();
        const wrapper = paragraph.querySelector('.fluent-read-bilingual-content');
        const originalSession = getFullPageTranslationFrameState();
        runtime.config.translationScope = 'all';
        runtime.config.to = 'ja';
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(link.textContent).toBe('Workflows');
        expect(paragraph.querySelector('.fluent-read-bilingual-content')).toBe(wrapper);
        expect(getFullPageTranslationFrameState()).toMatchObject({
            scope: 'content', fullPageMode: 'viewport', sessionId: originalSession.sessionId,
            translationConfig: {targetLanguage: 'zh'},
        });
        restoreOriginalContent();
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        expect(getFullPageTranslationFrameState()).toMatchObject({
            scope: 'all', fullPageMode: 'viewport', translationConfig: {targetLanguage: 'ja'},
        });
        expect(link.textContent).toBe('Workflows');
        TestIntersectionObserver.instances.at(-1)!.emit(link, true);
        await finishScheduledWork();
        expect(link.textContent).toBe('译:Workflows');
        expect(getTranslationState(link)?.scope).toBe('all');
        const translatedState = getTranslationState(link);
        link.setAttribute('class', 'host-navigation-link');
        TestMutationObserver.instances.at(-1)!.emit([{type: 'attributes', target: link,
            attributeName: 'class', oldValue: null, addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(getTranslationState(link)).toBe(translatedState);
        expect(link.textContent).toBe('译:Workflows');
        expect(link.getAttribute('href')).toBe('/workflows');
        runtime.config.translationScope = 'content';
        autoTranslateEnglishPage();
        expect(link.textContent).toBe('译:Workflows');
        expect(getFullPageTranslationFrameState().scope).toBe('all');
        restoreOriginalContent();
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        expect(getFullPageTranslationFrameState().scope).toBe('content');
        expect(TestIntersectionObserver.instances.at(-1)!.observed.has(link)).toBe(false);
        expect(link.textContent).toBe('Workflows');
    });

    it('只返回本次成功建立的真实会话身份，并拒绝活动会话中的重复启动', () => {
        const started = autoTranslateEnglishPage({profileId: 'quick'});
        expect(started).toEqual(expect.any(Number));
        expect(getFullPageTranslationFrameState().sessionId).toBe(started);
        expect(getFullPageTranslationSessionId()).toBe(started);
        expect(autoTranslateEnglishPage({profileId: 'other'})).toBeUndefined();
        expect(getFullPageTranslationFrameState().sessionId).toBe(started);
        restoreOriginalContent();
        expect(getFullPageTranslationSessionId()).toBeUndefined();
    });

    it('进度同步订阅修改配置时仍冻结启动时原本的配置', () => {
        let armed = false;
        const unsubscribe = subscribeFullPageTranslationProgress(progress => {
            if (!armed || !progress.active) return;
            armed = false;
            runtime.config.to = 'ja';runtime.config.fullPageTranslationMode = 'all';runtime.config.translationScope = 'all';
        });
        try {
            armed = true;autoTranslateEnglishPage({profileId: 'quick'});
            expect(getFullPageTranslationFrameState()).toMatchObject({scope: 'content', fullPageMode: 'viewport',
                translationConfig: {targetLanguage: 'zh'}});
        } finally {unsubscribe();}
    });

    it('会话资源构造失败不留下活动进度，也允许之后重试', () => {
        replaceGlobal('IntersectionObserver', class {constructor() {throw new Error('observer unavailable');}});
        expect(() => autoTranslateEnglishPage({profileId: 'quick'})).toThrow('observer unavailable');
        expect(isFullPageTranslationActive()).toBe(false);
        expect(getFullPageTranslationProgress().active).toBe(false);
        replaceGlobal('IntersectionObserver', TestIntersectionObserver);
        expect(autoTranslateEnglishPage({profileId: 'retry'})).toEqual(expect.any(Number));
        expect(getFullPageTranslationFrameState().translationConfig?.profileId).toBe('retry');
    });

    it('进度订阅者同步恢复时取消未完成的启动', () => {
        let armed = false;
        const unsubscribe = subscribeFullPageTranslationProgress(progress => {
            if (!armed || !progress.active) return;
            armed = false;restoreOriginalContent();
        });
        try {
            armed = true;
            expect(autoTranslateEnglishPage({profileId: 'quick'})).toBeUndefined();
            expect(isFullPageTranslationActive()).toBe(false);
            expect(getFullPageTranslationFrameState().sessionId).toBeNull();
        } finally {unsubscribe();}
    });

    it('启动调用不能把状态通知同步重入创建的外部会话当作自己的会话', () => {
        let armed = true;
        const unsubscribe = subscribeTranslationToolbarStatus(status => {
            if (status !== 'translating' || !armed) return;
            armed = false;
            restoreOriginalContent();
            autoTranslateEnglishPage({profileId: 'external'});
        });
        try {
            const started = autoTranslateEnglishPage({profileId: 'quick'});
            expect(started).toBeUndefined();
            expect(getFullPageTranslationFrameState().translationConfig?.profileId).toBe('external');
        } finally {unsubscribe();}
    });

    it('创建时同步 progress 重入不能覆盖已启动的外部会话', () => {
        let armed = false;
        const unsubscribe = subscribeFullPageTranslationProgress(progress => {
            if (!armed || !progress.active) return;
            armed = false;
            autoTranslateEnglishPage({profileId: 'external'});
        });
        try {
            armed = true;
            autoTranslateEnglishPage({profileId: 'quick'});
            expect(getFullPageTranslationFrameState().translationConfig?.profileId).toBe('external');
            expect(getFullPageTranslationProgress().sessionId).toBe(getFullPageTranslationFrameState().sessionId);
            expect(TestIntersectionObserver.instances).toHaveLength(1);
        } finally {unsubscribe();}
    });

    it("Issue 422 保存全部节点后普通全文持续翻译动态菜单，并支持关闭后恢复和再次开启", async () => {
        runtime.config.translationScope = 'all';
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<nav><button>Open menu</button></nav>';
        const button = document.querySelector<HTMLElement>('button')!;
        const originalText = button.firstChild;
        setLayoutBox(button, 100, 30);
        runtime.candidates = [{element: button, kind: 'control', reason: 'menu', scope: 'all'}];
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(button.textContent).toBe('译:Open menu');
        expect(button.firstChild).toBe(originalText);
        runtime.config.translationScope = 'content';
        const item = document.createElement('div'); item.setAttribute('role', 'menuitem'); item.textContent = 'Execute workflow';
        document.body.append(item); setLayoutBox(item, 200, 30);
        runtime.candidates.push({element: item, kind: 'control', reason: 'dynamic-menu', scope: 'all'});
        TestMutationObserver.instances.at(-1)!.emit([{
            type: 'childList', target: document.body, addedNodes: [item], removedNodes: [],
        } as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(item.textContent).toBe('译:Execute workflow');
        restoreOriginalContent();
        expect(button.textContent).toBe('Open menu'); expect(item.textContent).toBe('Execute workflow');
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(button.textContent).toBe('Open menu'); expect(item.textContent).toBe('Execute workflow');
        restoreOriginalContent();
        runtime.config.translationScope = 'all';
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(button.textContent).toBe('译:Open menu'); expect(item.textContent).toBe('译:Execute workflow');
    });

    it("Issue 422 保存范围不取消在途请求，恢复后拒绝迟到的全部节点译文", async () => {
        runtime.config.display = 1;
        runtime.config.translationScope = 'all';
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<p>Pending paragraph.</p><button>Credentials</button>';
        const paragraph = document.querySelector<HTMLElement>('p')!;
        const button = document.querySelector<HTMLElement>('button')!;
        setLayoutBox(paragraph, 600, 90); setLayoutBox(button, 100, 30);
        runtime.candidates = [{element: paragraph, kind: 'content', reason: 'paragraph', scope: 'all'}, {element: button, kind: 'control', reason: 'menu', scope: 'all'}];
        const pendingParagraph = deferred<string[]>(); const pendingButton = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(pendingParagraph.promise).mockReturnValueOnce(pendingButton.promise);
        autoTranslateEnglishPage(); await vi.advanceTimersByTimeAsync(50); await waitForRequestCount(2);
        const controller = getTranslationState(paragraph)!.controller;
        runtime.config.translationScope = 'content';
        autoTranslateEnglishPage();
        expect(controller.signal.aborted).toBe(false);
        pendingParagraph.resolve(['正文译文']); await vi.advanceTimersByTimeAsync(100);
        expect(paragraph.querySelector('.fluent-read-bilingual-content')?.textContent).toBe('正文译文');
        restoreOriginalContent(); pendingButton.resolve(['凭据']); await finishScheduledWork();
        expect(button.textContent).toBe('Credentials'); expect(paragraph.textContent).toBe('Pending paragraph.');
        expect(isFullPageTranslationActive()).toBe(false);
    });

    it.each([0, 1])('动态控件在翻译、恢复、重译与旧响应晚到后保留节点、点击监听和宿主状态，display=%s', async display => {
        runtime.config.display = display;
        runtime.config.translationScope = 'all';
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<button id="execute" class="ready" aria-expanded="false"><span>Execute workflow</span></button>';
        const button = document.querySelector<HTMLElement>('#execute')!;
        const label = button.firstElementChild!;
        const source = label.firstChild as Text;
        const click = vi.fn(() => {
            button.className = 'expanded';
            button.setAttribute('aria-expanded', 'true');
        });
        button.addEventListener('click', click);
        setLayoutBox(button, 200, 30);
        runtime.candidates = [{element: button, kind: 'control', reason: 'dynamic-application-control', scope: 'all'}];

        autoTranslateEnglishPage(); await finishScheduledWork();
        button.dispatchEvent(new window.Event('click', {bubbles: true}));
        TestMutationObserver.instances.at(-1)!.emit([{type: 'attributes', target: button,
            attributeName: 'class', oldValue: 'ready', addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(button.textContent).toBe('译:Execute workflow');
        expect(button.firstElementChild).toBe(label); expect(label.firstChild).toBe(source);
        restoreOriginalContent();
        expect(button.textContent).toBe('Execute workflow');
        expect(button.className).toBe('expanded'); expect(button.getAttribute('aria-expanded')).toBe('true');

        source.nodeValue = 'Execute intermediate workflow';
        expect(button.textContent).toBe('Execute intermediate workflow');
        const abandoned = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(abandoned.promise);
        autoTranslateEnglishPage(); await finishScheduledWork(); await waitForRequestCount(2);
        restoreOriginalContent();
        source.nodeValue = 'Execute latest workflow';
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(button.textContent).toBe('译:Execute latest workflow');
        abandoned.resolve(['旧请求不能覆盖最新控件']); await finishScheduledWork();
        expect(button.textContent).toBe('译:Execute latest workflow');
        expect(button.firstElementChild).toBe(label); expect(label.firstChild).toBe(source);
        button.dispatchEvent(new window.Event('click', {bubbles: true}));
        restoreOriginalContent();
        expect(button.textContent).toBe('Execute latest workflow');
        button.dispatchEvent(new window.Event('click', {bubbles: true}));
        expect(click).toHaveBeenCalledTimes(3);
        expect(button.className).toBe('expanded'); expect(button.getAttribute('aria-expanded')).toBe('true');
    });

    it("Issue 422 全部节点全文接管旧悬浮正文标签时改为原位控件，保留 Text 身份", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<div id="label">Research documents</div>';
        const label = document.querySelector<HTMLElement>('#label')!;
        const text = label.firstChild;
        setLayoutBox(label, 200, 30);
        runtime.candidates = [{element: label, kind: 'content', reason: 'generic-block'}];
        translateBilingualFixture(label, false); await finishScheduledWork();
        expect(label.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        runtime.candidates = [{element: label, kind: 'control', reason: 'application-label', scope: 'all'}];
        runtime.config.translationScope = 'all'; runtime.config.fullPageTranslationMode = 'all';
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(label.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(0);
        expect(label.textContent).toBe('译:Research documents');
        expect(label.firstChild).toBe(text);
        expect(getTranslationState(label)).toMatchObject({scope: 'all', kind: 'control'});
        restoreOriginalContent();
        expect(label.textContent).toBe('Research documents'); expect(label.firstChild).toBe(text);
    });

    it.each(['content', 'control'] as const)("Issue 422 全部节点全文扩大已有悬浮 %s 的可译槽，并保留旁边正文 owner", async (kind) => {
        runtime.config.display = 1;
        document.body.innerHTML = '<div id="target">Search <span data-content-excluded>Analysis completed</span></div><p id="prose">Stable paragraph.</p>';
        const target = document.querySelector<HTMLElement>('#target')!;
        const prose = document.querySelector<HTMLElement>('#prose')!;
        const label = target.querySelector('span')!;
        setLayoutBox(target, 250, 40); setLayoutBox(prose, 600, 90);
        runtime.candidates = [{element: target, kind, reason: 'adapter'}, {element: prose, kind: 'content', reason: 'paragraph'}];
        translateBilingualFixture(target, false); translateBilingualFixture(prose, false); await finishScheduledWork();
        // 多槽候选现改为整块请求，来源是拼好的整段文本而不是单个片段。
        const requestedText = () => runtime.requests.mock.calls.flatMap(([sources]) => sources).join('\n');
        expect(requestedText()).not.toContain('Analysis completed');
        const proseWrapper = prose.querySelector('.fluent-read-bilingual-content');
        runtime.candidates = [{element: target, kind, reason: 'expanded', scope: 'all'}, {element: prose, kind: 'content', reason: 'paragraph', scope: 'all'}];
        runtime.config.translationScope = 'all'; runtime.config.fullPageTranslationMode = 'all';
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(requestedText()).toContain('Analysis completed');
        expect(getTranslationState(target)?.scope).toBe('all');
        expect(prose.querySelector('.fluent-read-bilingual-content')).toBe(proseWrapper);
        if (kind === 'control') expect(label.textContent).toBe('译:Analysis completed');
        restoreOriginalContent();
        expect(target.textContent).toBe('Search Analysis completed'); expect(target.querySelector('span')).toBe(label);
    });

    it("Issue 422 全部节点全文保留已有悬浮正文，不为内部链接创建嵌套候选", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p>Read <a href="/guide">the guide</a>.</p>';
        const paragraph = document.querySelector<HTMLElement>('p')!; const link = document.querySelector<HTMLElement>('a')!;
        setLayoutBox(paragraph, 600, 90); setLayoutBox(link, 100, 30);
        runtime.candidates = [{element: paragraph, kind: 'content', reason: 'paragraph'}, {element: link, kind: 'control', reason: 'inline link', scope: 'all'}];
        translateBilingualFixture(paragraph, false); await finishScheduledWork();
        runtime.config.translationScope = 'all'; runtime.config.fullPageTranslationMode = 'all';
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(paragraph.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(link.textContent).toBe('the guide'); expect(getTranslationState(link)).toBeUndefined();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it('Issue 422 延迟悬浮捕获触发时范围，关闭设置后下一手势恢复默认候选边界', async () => {
        document.body.innerHTML = '<button>Execute workflow</button>';
        const button = document.querySelector<HTMLElement>('button')!;
        const originalText = button.firstChild;
        setLayoutBox(button, 200, 30);
        runtime.pointCandidate = {element: button, kind: 'control', reason: 'button', scope: 'all'};
        runtime.candidates = [runtime.pointCandidate];
        handleTranslation(20, 20, {delayMs: 100});
        runtime.config.translationScope = 'all';
        await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();
        handleTranslation(20, 20, {delayMs: 100});
        runtime.config.translationScope = 'content';
        await finishScheduledWork();
        expect(button.textContent).toBe('译:Execute workflow');
        expect(getTranslationState(button)?.scope).toBe('all');
        restoreOriginalContent();
        expect(button.firstChild).toBe(originalText);
        handleTranslation(20, 20); await finishScheduledWork();
        expect(button.textContent).toBe('Execute workflow');
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        handleTranslation(20, 20, {scope: 'all'}); await finishScheduledWork();
        expect(button.textContent).toBe('译:Execute workflow');
    });

    it('路由切换撤回悬浮延时，不把旧坐标用于新页面，新的手势可正常执行', async () => {
        document.body.innerHTML = '<p>Old route paragraph.</p>';
        const oldTarget = document.querySelector<HTMLElement>('p')!;
        setLayoutBox(oldTarget, 200, 30);
        runtime.pointCandidate = {element: oldTarget, kind: 'content', reason: 'old route'};
        runtime.candidates = [runtime.pointCandidate];
        handleTranslation(20, 20, {delayMs: 100});
        resetFullPageTranslationRouteState();
        document.body.innerHTML = '<p>New route paragraph.</p>';
        const newTarget = document.querySelector<HTMLElement>('p')!;
        setLayoutBox(newTarget, 200, 30);
        runtime.pointCandidate = {element: newTarget, kind: 'content', reason: 'new route'};
        runtime.candidates = [runtime.pointCandidate];
        await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();
        expect(newTarget.textContent).toBe('New route paragraph.');
        handleTranslation(20, 20, {delayMs: 0, continuous: true});
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.requests).toHaveBeenCalledWith(['New route paragraph.']);
        expect(singleTranslationText(newTarget)).toBe('译:New route paragraph.');
    });

    it.each(['old', 'replacement', 'new-request'] as const)('%s owner 的恢复或新请求只撤销相应重挂令牌', async which => {
        document.body.innerHTML = '<p id="first">First original paragraph.</p><p id="second">Second original paragraph.</p><p id="replacement">Replacement.</p>';
        const first = document.querySelector<HTMLElement>('#first')!;
        const second = document.querySelector<HTMLElement>('#second')!;
        const replacement = document.querySelector<HTMLElement>('#replacement')!;
        [first, second, replacement].forEach(element => setLayoutBox(element, 300, 40));
        const pending = deferred<string[]>();
        runtime.requests.mockImplementation(() => pending.promise);
        const attempts: Array<{cancel: ReturnType<typeof vi.fn>}> = [];
        const spy = vi.spyOn(hoverRemountRecovery, 'trackHoverRemount').mockImplementation((candidate, _x, _y, _current, onCancel) => {
            const cancel = vi.fn(() => onCancel?.());
            attempts.push({cancel});
            return {cancel, ownsOwner: element => element === candidate.element || (candidate.element === first && element === replacement),
                waitForReplacement: async () => true, finish: () => null};
        });
        try {
            runtime.pointCandidate = {element: first, kind: 'content', reason: 'first', scope: 'content'};
            runtime.candidates = [runtime.pointCandidate];
            handleTranslation(20, 20, {inputSource: 'mouse-shortcut'});
            await waitForRequestCount(1);
            runtime.pointCandidate = {element: second, kind: 'content', reason: 'second', scope: 'content'};
            runtime.candidates = [runtime.pointCandidate];
            handleTranslation(20, 20, {inputSource: 'mouse-shortcut'});
            await waitForRequestCount(2);
            expect(attempts).toHaveLength(2);
            if (which === 'old') first.remove();
            if (which === 'new-request') {
                runtime.pointCandidate = {element: replacement, kind: 'content', reason: 'replacement', scope: 'content'};
                runtime.candidates = [runtime.pointCandidate];
                handleTranslation(20, 20);
                await waitForRequestCount(3);
            } else restoreTranslationOwner(which === 'old' ? first : replacement);
            expect(attempts[0]!.cancel).toHaveBeenCalledOnce();
            expect(attempts[1]!.cancel).not.toHaveBeenCalled();
            pending.resolve(['译文']);
            await finishScheduledWork();
        } finally { spy.mockRestore(); }
    });

    it.each(['changed', 'removed', 'context-only', 'cancelled'] as const)('重挂时个人校订 %s：新 owner 重查，取消不重试', async action => {
        runtime.config.display = 1;
        runtime.config.personalCorrectionsEnabled = true;
        runtime.realSourceSnapshots = true;
        replaceGlobal('location', {href: 'https://x.com/user/status/123'});
        replaceGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
        replaceGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
        document.body.innerHTML = '<main><h2>Context heading</h2><article><p id="old">The original sentence stays the same.</p></article></main>';
        const old = document.querySelector<HTMLElement>('#old')!;
        setLayoutBox(old, 300, 40);
        const replacement = old.cloneNode(true) as HTMLElement;
        const candidate = {element: old, kind: 'content' as const, reason: 'post', scope: 'content' as const};
        const replacementCandidate = {...candidate, element: replacement};
        runtime.pointCandidate = candidate; runtime.candidates = [candidate];
        const pending = deferred<Awaited<ReturnType<typeof personalCorrections.lookup>>>();
        const previous = {exact: {id: 'old-correction', revision: 1, translation: '旧校订'}};
        const updated = {exact: {id: 'new-correction', revision: 2, translation: '新校订'}};
        const lookup = vi.spyOn(personalCorrections, 'lookup')
            .mockResolvedValueOnce(previous as never)
            .mockReturnValueOnce(pending.promise)
            .mockResolvedValue((action === 'changed' ? updated : action === 'context-only' ? previous : {}) as never);
        const track = vi.spyOn(hoverRemountRecovery, 'trackHoverRemount').mockImplementation((_candidate, _x, _y, _current, onCancel) => ({
            cancel: () => onCancel?.(), ownsOwner: element => element === old || element === replacement, waitForReplacement: async () => true,
            finish: stale => stale ? replacementCandidate : null,
        }));
        try {
            handleTranslation(20, 20, {inputSource: 'mouse-shortcut'});
            for (let count = 0; count < 30 && lookup.mock.calls.length < 2; count++) await vi.advanceTimersByTimeAsync(1);
            expect(lookup).toHaveBeenCalledTimes(2);
            old.replaceWith(replacement); setLayoutBox(replacement, 300, 40);
            runtime.pointCandidate = replacementCandidate; runtime.candidates = [replacementCandidate];
            if (action === 'cancelled') restoreTranslationOwner(old);
            pending.resolve((action === 'changed' ? updated : action === 'removed' ? {} : previous) as never);
            await finishScheduledWork();
            if (action === 'cancelled') {
                expect(lookup).toHaveBeenCalledTimes(2);
                expect(replacement.querySelector('.fluent-read-bilingual-content')).toBeNull();
            } else {
                expect(lookup.mock.calls.length).toBeGreaterThanOrEqual(3);
                expect(lookup.mock.calls[2]![0].context).toBe('Context heading');
                expect(replacement.querySelector('.fluent-read-bilingual-content')?.textContent)
                    .toBe(action === 'changed' ? '新校订' : action === 'context-only' ? '旧校订' : '译:The original sentence stays the same.');
            }
        } finally {track.mockRestore(); lookup.mockRestore();}
    });

    it.each(['accept', 'abort-rejection', 'other-owner', 'reason', 'scope', 'nodes', 'visualRange', 'manualChunk', 'sourceLine', 'applicationShellPolicyId', 'existing-state'] as const)(
        '布局脱离后有界等待并复核重挂候选：%s', async variant => {
            runtime.config.display = 1;
            document.body.innerHTML = '<article><p id="old">Original pending paragraph.</p></article>';
            const old = document.querySelector<HTMLElement>('#old')!;
            const replacement = old.cloneNode(true) as HTMLElement;
            setLayoutBox(old, 300, 40); setLayoutBox(replacement, 300, 40);
            const candidate = {element: old, kind: 'content' as const, reason: 'post', scope: 'content' as const};
            const replacementCandidate = {...candidate, element: replacement};
            const pending = deferred<string[]>(); runtime.requests.mockImplementationOnce(() => pending.promise);
            const finish = vi.fn((stale: boolean) => stale ? replacementCandidate : null);
            const cancelFrame = vi.fn();
            replaceGlobal('requestAnimationFrame', () => 37);
            replaceGlobal('cancelAnimationFrame', cancelFrame);
            const track = vi.spyOn(hoverRemountRecovery, 'trackHoverRemount').mockImplementation((_candidate, _x, _y, _current, onCancel) => ({
                cancel: () => onCancel?.(), ownsOwner: element => element === old || element === replacement, waitForReplacement: async () => true, finish,
            }));
            try {
                runtime.pointCandidate = candidate; runtime.candidates = [candidate];
                handleTranslation(20, 20, {inputSource: 'mouse-shortcut'});
                await waitForRequestCount(1);
                const state = getTranslationState(old)!;
                old.replaceWith(replacement);
                state.layoutDetachedDiscard = true;
                state.controller.abort();
                const changed: Record<string, unknown> = {element: replacement, kind: 'content', reason: 'post', scope: 'content'};
                let other: HTMLElement | undefined;
                if (variant === 'other-owner') {
                    other = document.createElement('p'); other.textContent = 'Another paragraph.';
                    replacement.parentElement!.appendChild(other); setLayoutBox(other, 300, 40);
                    changed.element = other;
                }
                if (variant === 'reason') changed.reason = 'other';
                if (variant === 'scope') changed.scope = undefined;
                if (variant === 'nodes') changed.nodes = [replacement.firstChild];
                if (variant === 'visualRange' || variant === 'manualChunk') changed[variant] = {};
                if (variant === 'sourceLine' || variant === 'applicationShellPolicyId') changed[variant] = 'different';
                runtime.pointCandidate = changed as typeof candidate; runtime.candidates = [runtime.pointCandidate];
                if (variant === 'existing-state') beginTranslation(replacement, 'bilingual');
                if (variant === 'abort-rejection') pending.reject(new Error('aborted'));
                else pending.resolve(['迟到旧译文']);
                await vi.advanceTimersByTimeAsync(50);
                expect(finish).not.toHaveBeenCalled();
                await vi.advanceTimersByTimeAsync(60);
                expect(cancelFrame).toHaveBeenCalledWith(37);
                expect(finish).toHaveBeenCalledWith(true);
                await finishScheduledWork();
                expect(runtime.pointCalls.at(-1)).toEqual([20, 20, 'content']);
                if (variant === 'accept' || variant === 'abort-rejection') expect(replacement.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
                else {
                    expect(runtime.requests).toHaveBeenCalledTimes(1);
                    expect(replacement.querySelector('.fluent-read-bilingual-content')).toBeNull();
                    if (other) expect(other.querySelector('.fluent-read-bilingual-content')).toBeNull();
                }
            } finally { track.mockRestore(); }
        },
    );

    it.each(['replacement', 'restore', 'reconnected'] as const)(
        '校订复验挂起时布局中止：%s 不等待旧校订或误用旧 owner', async action => {
            runtime.config.display = 1;
            replaceGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
            replaceGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
            document.body.innerHTML = '<article><p id="old">A pending correction must not pin a replaced paragraph.</p></article>';
            const old = document.querySelector<HTMLElement>('#old')!;
            const replacement = old.cloneNode(true) as HTMLElement;
            setLayoutBox(old, 300, 40); setLayoutBox(replacement, 300, 40);
            const candidate = {element: old, kind: 'content' as const, reason: 'post', scope: 'content' as const};
            const replacementCandidate = {...candidate, element: replacement};
            runtime.pointCandidate = candidate; runtime.candidates = [candidate];
            const pendingCheck = deferred<boolean>();
            const guard = vi.spyOn(personalCorrectionRuntime, 'personalCorrectionIsCurrent')
                .mockImplementationOnce(() => pendingCheck.promise).mockResolvedValue(true);
            const finish = vi.fn((stale: boolean) => stale ? replacementCandidate : null);
            const track = vi.spyOn(hoverRemountRecovery, 'trackHoverRemount').mockImplementation((_candidate, _x, _y, _current, onCancel) => ({
                cancel: () => onCancel?.(), ownsOwner: element => element === old || element === replacement,
                waitForReplacement: async () => true, finish,
            }));
            try {
                handleTranslation(20, 20, {inputSource: 'mouse-shortcut'});
                for (let i = 0; i < 30 && guard.mock.calls.length === 0; i++) await vi.advanceTimersByTimeAsync(1);
                expect(guard).toHaveBeenCalledOnce();
                const oldState = getTranslationState(old)!;
                old.replaceWith(replacement);
                runtime.pointCandidate = replacementCandidate; runtime.candidates = [replacementCandidate];
                if (action === 'restore') restoreTranslationOwner(old);
                if (action === 'reconnected') replacement.replaceWith(old);
                if (action !== 'restore') {oldState.layoutDetachedDiscard = true; oldState.controller.abort();}
                await finishScheduledWork();
                if (action === 'replacement') {
                    expect(finish).toHaveBeenCalledWith(true);
                    expect(replacement.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
                    expect(guard).toHaveBeenCalledTimes(2);
                } else {
                    expect(replacement.querySelector('.fluent-read-bilingual-content')).toBeNull();
                    expect(old.querySelector('.fluent-read-bilingual-content')).toBeNull();
                    expect(guard).toHaveBeenCalledOnce();
                    if (action === 'reconnected') expect(finish).toHaveBeenCalledWith(false);
                    else expect(finish).not.toHaveBeenCalled();
                }
                pendingCheck.reject(new Error('obsolete correction check'));
                await finishScheduledWork();
                expect(replacement.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(action === 'replacement' ? 1 : 0);
            } finally { pendingCheck.resolve(true); guard.mockRestore(); track.mockRestore(); }
        },
    );

    it('普通 abort 后 owner 脱离不视为布局清理，不进入重挂重试', async () => {
        document.body.innerHTML = '<p>Cancelled source paragraph.</p>';
        const old = document.querySelector<HTMLElement>('p')!; setLayoutBox(old, 300, 40);
        const candidate = {element: old, kind: 'content' as const, reason: 'post', scope: 'content' as const};
        runtime.pointCandidate = candidate; runtime.candidates = [candidate];
        const pending = deferred<string[]>(); runtime.requests.mockImplementationOnce(() => pending.promise);
        const finish = vi.fn(() => null);
        const track = vi.spyOn(hoverRemountRecovery, 'trackHoverRemount').mockImplementation((_candidate, _x, _y, _current, onCancel) => ({
            cancel: () => onCancel?.(), ownsOwner: element => element === old, waitForReplacement: async () => true, finish,
        }));
        try {
            handleTranslation(20, 20, {inputSource: 'mouse-shortcut'}); await waitForRequestCount(1);
            getTranslationState(old)!.controller.abort(); old.remove(); pending.resolve(['迟到译文']);
            await finishScheduledWork();
            expect(finish).toHaveBeenCalledWith(false);
            expect(runtime.requests).toHaveBeenCalledOnce();
        } finally {track.mockRestore();}
    });

    it.each(['replaced', 'cancelled'] as const)('旧请求先结束时保持重挂令牌直至替换或取消：%s', async action => {
        runtime.config.display = 1;
        replaceGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
        replaceGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
        document.body.innerHTML = '<article><p id="old">Original pending paragraph.</p></article>';
        const old = document.querySelector<HTMLElement>('#old')!;
        const replacement = old.cloneNode(true) as HTMLElement;
        setLayoutBox(old, 300, 40); setLayoutBox(replacement, 300, 40);
        const candidate = {element: old, kind: 'content' as const, reason: 'post', scope: 'content' as const};
        const replacementCandidate = {...candidate, element: replacement};
        runtime.pointCandidate = candidate; runtime.candidates = [candidate];
        const request = deferred<string[]>(), waiting = deferred<boolean>();
        runtime.requests.mockImplementationOnce(() => request.promise);
        const waitForReplacement = vi.fn(() => waiting.promise);
        const finish = vi.fn((stale: boolean) => stale ? replacementCandidate : null);
        const cancel = vi.fn(() => waiting.resolve(false));
        const track = vi.spyOn(hoverRemountRecovery, 'trackHoverRemount').mockImplementation((_candidate, _x, _y, _current, onCancel) => ({
            cancel: () => {cancel(); onCancel?.();}, ownsOwner: element => element === old || element === replacement,
            waitForReplacement, finish,
        }));
        try {
            handleTranslation(20, 20, {inputSource: 'mouse-shortcut'}); await waitForRequestCount(1);
            const state = getTranslationState(old)!;
            old.replaceWith(replacement); state.layoutDetachedDiscard = true; state.controller.abort();
            runtime.pointCandidate = replacementCandidate; runtime.candidates = [replacementCandidate];
            request.resolve(['迟到旧译文']);
            await vi.advanceTimersByTimeAsync(10);
            expect(waitForReplacement).toHaveBeenCalledOnce();
            expect(runtime.requests).toHaveBeenCalledOnce();
            if (action === 'cancelled') restoreTranslationOwner(replacement);
            else waiting.resolve(true);
            await finishScheduledWork();
            if (action === 'cancelled') {
                expect(cancel).toHaveBeenCalled();
                expect(finish).not.toHaveBeenCalled();
                expect(runtime.requests).toHaveBeenCalledOnce();
                expect(replacement.querySelector('.fluent-read-bilingual-content')).toBeNull();
            } else {
                expect(finish).toHaveBeenCalledWith(true);
                // 同源请求可由当前会话复用，关键行为是最终新 owner 真正显示译文。
                expect(runtime.requests.mock.calls.length).toBeGreaterThanOrEqual(1);
                expect(runtime.requests.mock.calls.length).toBeLessThanOrEqual(2);
                expect(replacement.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
            }
        } finally {track.mockRestore();}
    });

    it.each(['hidden', 'disabled', 'session-reset', 'generation-invalidated'])(
        '悬浮 timer 在 %s 后失效，迟到回调不能启动新的请求', async reason => {
            document.body.innerHTML = '<p>Delayed hover paragraph.</p>';
            const target = document.querySelector<HTMLElement>('p')!;
            setLayoutBox(target, 200, 30);
            runtime.pointCandidate = {element: target, kind: 'content', reason: 'delayed hover'};
            runtime.candidates = [runtime.pointCandidate];
            handleTranslation(20, 20, {delayMs: 100});
            if (reason === 'hidden') Object.defineProperty(document, 'visibilityState', {value: 'hidden'});
            if (reason === 'disabled') runtime.config.on = false;
            if (reason === 'session-reset') resetHoverTranslationRequestSession(new Error('hover owner disposed'));
            if (reason === 'generation-invalidated') invalidateHoverTranslationRequestSession();
            await finishScheduledWork();
            expect(runtime.requests).not.toHaveBeenCalled();
            expect(target.textContent).toBe('Delayed hover paragraph.');
            Object.defineProperty(document, 'visibilityState', {value: 'visible'});
            runtime.config.on = true;
            handleTranslation(20, 20);
            await finishScheduledWork();
            expect(runtime.requests).toHaveBeenCalledOnce();
            expect(runtime.requests).toHaveBeenCalledWith(['Delayed hover paragraph.']);
            expect(singleTranslationText(target)).toBe('译:Delayed hover paragraph.');
        },
    );

    it.each(['hidden', 'disabled'])(
        '在 %s 状态触发悬浮时撤回之前排队的任务且不新建 timer', async reason => {
            document.body.innerHTML = '<p>Pending hover paragraph.</p>';
            const target = document.querySelector<HTMLElement>('p')!;
            setLayoutBox(target, 200, 30);
            runtime.pointCandidate = {element: target, kind: 'content', reason: 'pending hover'};
            runtime.candidates = [runtime.pointCandidate];
            handleTranslation(20, 20, {delayMs: 100});
            if (reason === 'hidden') Object.defineProperty(document, 'visibilityState', {value: 'hidden'});
            if (reason === 'disabled') runtime.config.on = false;
            handleTranslation(20, 20);
            Object.defineProperty(document, 'visibilityState', {value: 'visible'});
            runtime.config.on = true;
            await finishScheduledWork();
            expect(runtime.requests).not.toHaveBeenCalled();
        },
    );

    it('Issue 422 全部节点设置仍保护输入内容，普通全文与悬浮只翻译旁边可见标签', async () => {
        runtime.config.translationScope = 'all'; runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<label>Search projects</label><input value="Private query"><textarea>Private draft</textarea><div translate="no">Private label</div>';
        const label = document.querySelector<HTMLElement>('label')!;
        const input = document.querySelector('input')!; const textarea = document.querySelector('textarea')!;
        const privateLabel = document.querySelector<HTMLElement>('div')!;
        for (const element of [label, input, textarea, privateLabel]) setLayoutBox(element, 200, 30);
        runtime.candidates = [label, input, textarea, privateLabel].map((element) => ({element, kind: 'control', reason: 'form label', scope: 'all'}));
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(label.textContent).toBe('译:Search projects');
        expect(input.value).toBe('Private query'); expect(textarea.value).toBe('Private draft'); expect(privateLabel.textContent).toBe('Private label');
        expect(runtime.requests.mock.calls.flatMap(([texts]) => texts)).toEqual(['Search projects']);
        restoreOriginalContent();
        for (const candidate of runtime.candidates.slice(1)) {
            runtime.pointCandidate = candidate; handleTranslation(20, 20); await finishScheduledWork();
        }
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it.each([['outside','loading'], ['segment','loading'], ['outside','translated'], ['segment','translated'], ['outside','error'], ['segment','error']] as const)(
        '全属性观察保持 %s 属性写入下的 %s mixed run 与邻居所有权', async (location, phase) => {
            // 广域重扫使用 performance 的冷却时钟；与本例 fake timers 一同推进。
            replaceGlobal('performance', {now: () => Date.now()});
            runtime.config.display = 1;
            runtime.config.fullPageTranslationMode = 'all';
            document.body.innerHTML = '<aside id="outside"></aside><section id="main"><div id="mixed">Readable inline prefix <strong id="emphasis">with emphasized prose.</strong><p id="nested">Independent block child with explanatory text.</p></div></section>';
            const host = document.querySelector<HTMLElement>('#mixed')!;
            const emphasis = document.querySelector<HTMLElement>('#emphasis')!;
            const nested = document.querySelector<HTMLElement>('#nested')!;
            const outside = document.querySelector<HTMLElement>('#outside')!;
            const sourceNodes = [host.firstChild as Text, emphasis];
            setLayoutBox(host, 640, 120);
            setLayoutBox(nested, 640, 50);
            runtime.adapters = [{id: 'broad-attribute-observer', matches: () => true,
                decide: () => ({kind:'pass'}), observedAttributes: null}];
            runtime.candidates = [
                {element:host, nodes:sourceNodes, kind:'content', reason:'inline-run'},
                {element:nested, kind:'content', reason:'independent-block'},
            ];
            const pending = deferred<string[]>();
            runtime.requests.mockImplementation(origins => pending.promise.then(() => origins.map(origin => `译:${origin}`)));
            autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(51);
            await waitForRequestCount(2);
            const segment = host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
            const segmentState = getTranslationState(segment)!;
            const nestedState = getTranslationState(nested)!;
            expect(segmentState.syntheticSegment).toBe(true);
            if (phase === 'translated' || phase === 'error') {
                if (phase === 'translated') pending.resolve(['译文用于验证来源保持']);
                else pending.reject(new Error('fixture provider failure'));
                await finishScheduledWork();
            }
            expect(segmentState.phase).toBe(phase);
            const mutationTarget = location === 'outside' ? outside : segment;
            const attributeName = location === 'outside' ? 'data-unrelated-marker' : 'data-fr-translation-segment';
            mutationTarget.setAttribute(attributeName, 'true');
            TestMutationObserver.instances.at(-1)!.emit([{type:'attributes', target:mutationTarget, attributeName,
                oldValue:null, addedNodes:[], removedNodes:[]} as unknown as MutationRecord]);
            expect(segment.isConnected, 'intact synthetic source removed synchronously').toBe(true);
            expect(segmentState.controller.signal.aborted, 'unrelated attribute aborted exact mixed source').toBe(false);
            expect(nestedState.controller.signal.aborted, 'unrelated attribute aborted neighbor').toBe(false);
            expect(getTranslationState(segment)).toBe(segmentState);
            if (phase === 'loading') pending.resolve(['译文用于验证来源保持']);
            await finishScheduledWork();
            if (phase === 'error') {
                expect(getTranslationState(segment)?.phase).toBe('error');
                expect(getTranslationState(nested)?.phase).toBe('error');
            } else {
                expect(segment.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
                expect(nested.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
            }
            expect(runtime.requests).toHaveBeenCalledTimes(2);
        },
    );


    it.each(['protect', 'exclude', 'source-edit', 'forged-owner', 'removed-marker', 'moved-host', 'focus-boundary'] as const)(
        '全属性观察仍取消真实失效的 %s 来源，不放过同名标记伪装', async (change) => {
            // 广域重扫使用 performance 的冷却时钟；与本例 fake timers 一同推进。
            replaceGlobal('performance', {now: () => Date.now()});
            runtime.config.display = 1;
            runtime.config.fullPageTranslationMode = 'all';
            document.body.innerHTML = '<aside id="guard"><span id="flag"></span></aside><div id="mixed">Readable inline prefix <strong id="emphasis">with emphasized prose.</strong><p id="nested">Independent block explanation.</p></div><div id="other"></div>';
            const host = document.querySelector<HTMLElement>('#mixed')!;
            const emphasis = document.querySelector<HTMLElement>('#emphasis')!;
            const nested = document.querySelector<HTMLElement>('#nested')!;
            const flag = document.querySelector<HTMLElement>('#flag')!;
            const sourceNodes = [host.firstChild as Text, emphasis];
            setLayoutBox(host, 640, 120);
            setLayoutBox(nested, 640, 50);
            if (change === 'protect' || change === 'exclude') {
                runtime.adapters = compileSiteRulePack({version:1, rules:[{
                    id:'related-protection', name:'Related protection', match:{hosts:['example.com']},
                    mode:'augment', [change]:['#guard:has([data-block="yes"]) + #mixed'],
                }]});
                expect(runtime.adapters[0]!.observedAttributes).toBeNull();
            } else {
                runtime.adapters = [{id:'broad', matches:()=>true, decide:()=>({kind:'pass'}),
                    observedAttributes:null, genericCandidatePolicy:change === 'focus-boundary' ? 'targets-only' : 'allow'}];
            }
            runtime.candidates = change === 'forged-owner'
                ? [{element:nested, kind:'content', reason:'ordinary-paragraph'}]
                : [{element:host, nodes:sourceNodes, kind:'content', reason:'inline-run'},
                    {element:nested, kind:'content', reason:'nested-paragraph'}];
            const pending = deferred<void>();
            runtime.requests.mockImplementation(origins => pending.promise.then(() => origins.map(origin => `译:${origin}`)));
            autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(51);
            await waitForRequestCount(change === 'forged-owner' ? 1 : 2);
            const target = change === 'forged-owner' ? nested
                : host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
            const previous = getTranslationState(target)!;
            expect(previous.phase).toBe('loading');
            let mutationTarget = target;
            let attributeName = 'data-fr-translation-segment';
            let oldValue: string | null = null;
            if (change === 'protect' || change === 'exclude') {
                flag.setAttribute('data-block','yes');
                expect(runtime.adapters[0]!.shouldStayOriginal!(host,{url:new URL('https://example.com')})).toBe(true);
                mutationTarget = flag; attributeName = 'data-block';
            } else if (change === 'source-edit') {
                sourceNodes[0]!.textContent = 'The host replaced this source text.';
            } else if (change === 'forged-owner') {
                target.setAttribute(attributeName,'true');
                expect(previous.syntheticSegment).toBe(false);
            } else if (change === 'removed-marker') {
                target.removeAttribute(attributeName); oldValue = 'true';
            } else if (change === 'moved-host') {
                document.querySelector('#other')!.appendChild(target);
            } else {
                mutationTarget = flag; attributeName = 'data-ready';
                flag.setAttribute(attributeName,'no');
                runtime.candidateEligible.mockReturnValue(false);
            }
            TestMutationObserver.instances.at(-1)!.emit([{type:'attributes', target:mutationTarget,
                attributeName, oldValue, addedNodes:[], removedNodes:[]} as unknown as MutationRecord]);
            expect(previous.controller.signal.aborted).toBe(true);
            expect(getTranslationState(target)).toBeUndefined();
            if (change !== 'forged-owner') expect(target.isConnected).toBe(false);
            pending.resolve();
            await finishScheduledWork();
            if (change !== 'forged-owner') expect(target.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(0);
        },
    );

    it('合成段标记判定先校验精确所有权，再延迟读取来源槽', () => {
        document.body.innerHTML = '<div id="host"><span id="segment" data-fr-translation-segment="true">Readable source.</span></div><div id="other"></div>';
        const host = document.querySelector<HTMLElement>('#host')!;
        const segment = document.querySelector<HTMLElement>('#segment')!;
        const other = document.querySelector<HTMLElement>('#other')!;
        const state = {syntheticSegment: true, syntheticHost: host};
        const mutation = {type: 'attributes', target: segment, attributeName: 'data-fr-translation-segment',
            oldValue: null} as unknown as MutationRecord;
        const sourceIsCurrent = vi.fn(() => true);
        for (const invalid of [
            {...mutation, type: 'childList'},
            {...mutation, attributeName: 'data-marker'},
            {...mutation, target: other},
            {...mutation, oldValue: 'false'},
        ]) expect(isOwnSyntheticSegmentMarkerMutation(invalid as MutationRecord, segment, state, sourceIsCurrent)).toBe(false);
        expect(isOwnSyntheticSegmentMarkerMutation(mutation, segment, {...state, syntheticSegment: false}, sourceIsCurrent)).toBe(false);
        expect(isOwnSyntheticSegmentMarkerMutation(mutation, segment, {...state, syntheticHost: other}, sourceIsCurrent)).toBe(false);
        segment.removeAttribute('data-fr-translation-segment');
        expect(isOwnSyntheticSegmentMarkerMutation(mutation, segment, state, sourceIsCurrent)).toBe(false);
        expect(sourceIsCurrent).not.toHaveBeenCalled();
        segment.setAttribute('data-fr-translation-segment', 'true');
        sourceIsCurrent.mockReturnValueOnce(false);
        expect(isOwnSyntheticSegmentMarkerMutation(mutation, segment, state, sourceIsCurrent)).toBe(false);
        expect(isOwnSyntheticSegmentMarkerMutation(mutation, segment, state, sourceIsCurrent)).toBe(true);
        expect(sourceIsCurrent).toHaveBeenCalledTimes(2);
    });

    it("全文会话集中发布启动和结束状态事件", () => {
        const states: string[] = [];
        document.addEventListener("fluentread-translation-started", () => states.push("started"));
        document.addEventListener("fluentread-translation-ended", () => states.push("ended"));

        autoTranslateEnglishPage();
        expect(isFullPageTranslationActive()).toBe(true);
        expect(states).toEqual(["started"]);

        restoreOriginalContent();
        expect(isFullPageTranslationActive()).toBe(false);
        expect(states).toEqual(["started", "ended"]);
    });

    it('脏根合并保留 document 与 ShadowRoot 边界，并对异常 contains 保守处理', () => {
        document.body.innerHTML = '<div id="root"><p>Paragraph.</p></div><div id="other"></div>';
        const root = document.querySelector('#root')!;
        const paragraph = root.querySelector('p')!;
        expect(mutationRootContains(root, root)).toBe(true);
        expect(mutationRootContains(root, paragraph)).toBe(true);
        expect(mutationRootContains(root, document.querySelector('#other')!)).toBe(false);
        expect(mutationRootContains({} as Node, paragraph)).toBe(false);
        expect(mutationRootContains({contains() { throw new Error('host contains unavailable'); }} as unknown as Node, paragraph)).toBe(false);
        expect(collapseMutationRescanRoot(paragraph)).toBe(document.documentElement);
        const shadow = root.attachShadow({mode: 'open'});
        shadow.innerHTML = '<p>Shadow paragraph.</p>';
        expect(collapseMutationRescanRoot(shadow.firstChild!)).toBe(shadow);
        expect(isConnectedMutationRoot(document)).toBe(true);
        expect(isConnectedMutationRoot(root)).toBe(true);
        expect(isConnectedMutationRoot(shadow)).toBe(true);
        expect(isConnectedMutationRoot(document.createDocumentFragment())).toBe(false);
        root.remove();
        expect(isConnectedMutationRoot(root)).toBe(false);
        expect(isConnectedMutationRoot(shadow)).toBe(false);
    });

    it("全文 observer 覆盖译文 wrapper 的完整外层属性快照", () => {
        autoTranslateEnglishPage();
        expect(TestMutationObserver.instances[0]!.observe).toHaveBeenCalledWith(
            document.documentElement,
            expect.objectContaining({
                attributes: true,
                attributeOldValue: true,
                attributeFilter: expect.arrayContaining([
                    "class", "style", "lang", "dir", "translate", "data-fr-translation-owned",
                ]),
            }),
        );
    });

    it('网站属性观察覆盖 id/data 属性，focus 目标失效后恢复已提交译文，即使进入 watchIgnore', async () => {
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.display = 1;
        document.body.innerHTML = '<article data-state="ready"><p id="published">Readable published sentence.</p></article>';
        const article = document.querySelector('article')!;
        const paragraph = document.querySelector<HTMLElement>('p')!;
        setLayoutBox(paragraph, 400, 50);
        runtime.adapters = [{id: 'site', matches: () => true, decide: () => ({kind: 'pass'}), observedAttributes: ['id', 'class', 'data-state']}];
        runtime.candidates = [{element: paragraph, kind: 'content', reason: 'site:content'}];
        runtime.candidateEligible.mockImplementation(() => article.getAttribute('data-state') === 'ready');
        runtime.ignoreMutation.mockImplementation((element) => element.getAttribute('data-state') === 'private');
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const mutationObserver = TestMutationObserver.instances.at(-1)!;
        expect(mutationObserver.observe).toHaveBeenCalledWith(document.documentElement, expect.objectContaining({
            attributeFilter: expect.arrayContaining(['id', 'data-state']),
        }));
        const previous = getTranslationState(paragraph)!;
        expect(paragraph.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        article.setAttribute('data-state', 'private');
        mutationObserver.emit([{
            type: 'attributes', target: article, attributeName: 'data-state', oldValue: 'ready',
            addedNodes: [] as unknown as NodeList, removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        expect(previous.controller.signal.aborted).toBe(true);
        expect(getTranslationState(paragraph)).toBeUndefined();
        expect(paragraph.textContent).toBe('Readable published sentence.');
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        article.setAttribute('data-state', 'ready');
        mutationObserver.emit([{
            type: 'attributes', target: article, attributeName: 'data-state', oldValue: 'private',
            addedNodes: [] as unknown as NodeList, removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(paragraph.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
    });

    it('Bluesky 转发结构补齐后撤销已提交的标签译文', async () => {
        runtime.config.fullPageTranslationMode = 'all'; runtime.config.display = 1;
        runtime.realTextExtraction = true; runtime.realSourceSnapshots = true;
        document.body.innerHTML = `<main><div data-testid="feedItem-by-example" role="link"><div>
            <div></div><div><div></div><div><a id="repost" href="/profile/bsky.app" role="link"
                aria-label="Reposted by a public account" aria-pressed="false" data-no-underline="1">
                <div><div><div id="label" dir="auto">Reposted by a public account with a long display name</div></div></div>
            </a></div></div></div></div></main>`;
        const label = document.querySelector<HTMLElement>('#label')!;
        const link = document.querySelector<HTMLElement>('#repost')!;
        setLayoutBox(label, 400, 50);
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://bsky.app/profile/bsky.app'),
            adapters: composeSiteAdapters(builtinSiteRulePack, normalizeSiteAdaptationSettings(undefined))});
        expect(runtime.realCore.shouldStayOriginal(label)).toBe(false);
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(getTranslationState(label)?.phase).toBe('translated');
        expect(label.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        link.insertBefore(icon, link.firstChild);
        expect(runtime.realCore.shouldStayOriginal(label)).toBe(true);
        TestMutationObserver.instances.at(-1)!.emit([{type: 'childList', target: link, addedNodes: [icon], removedNodes: []} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(getTranslationState(label)).toBeUndefined();
        expect(label.querySelector('.fluent-read-bilingual-content')).toBeNull();
    });

    it('Bluesky 转发结构补齐时取消在途标签翻译，迟到结果不得插入', async () => {
        runtime.config.fullPageTranslationMode = 'all'; runtime.config.display = 1;
        runtime.realTextExtraction = true; runtime.realSourceSnapshots = true;
        document.body.innerHTML = `<main><div data-testid="feedItem-by-example" role="link"><div>
            <div></div><div><div></div><div><a id="repost" href="/profile/bsky.app" role="link"
                aria-label="Reposted by a public account" aria-pressed="false" data-no-underline="1">
                <div><div><div id="label" dir="auto">Reposted by a public account with a long display name</div></div></div>
            </a></div></div></div></div></main>`;
        const label = document.querySelector<HTMLElement>('#label')!, link = document.querySelector<HTMLElement>('#repost')!;
        setLayoutBox(label, 400, 50);
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://bsky.app/profile/bsky.app'),
            adapters: composeSiteAdapters(builtinSiteRulePack, normalizeSiteAdaptationSettings(undefined))});
        const pending = deferred<string[]>(); runtime.requests.mockReturnValueOnce(pending.promise);
        autoTranslateEnglishPage();
        // 来源准备可能跨多个调度切片，先确认请求已发出再变更结构。
        await vi.waitFor(() => expect(runtime.requests).toHaveBeenCalledOnce(), {timeout: 1_000, interval: 10});
        const state = getTranslationState(label)!;
        expect(state.phase).toBe('loading');
        const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); link.insertBefore(icon, link.firstChild);
        expect(runtime.realCore.shouldStayOriginal(label)).toBe(true);
        TestMutationObserver.instances.at(-1)!.emit([{type: 'childList', target: link, addedNodes: [icon], removedNodes: []} as unknown as MutationRecord]);
        expect(state.controller.signal.aborted).toBe(true);
        expect(getTranslationState(label)).toBeUndefined();
        pending.resolve(['迟到译文不得出现']); await finishScheduledWork();
        expect(label.querySelector('.fluent-read-bilingual-content')).toBeNull();
        expect(label.textContent).toBe('Reposted by a public account with a long display name');
    });

    it('Bluesky 动态新增完整转发链接保持原文，同时新帖正文仍参与全文翻译', async () => {
        runtime.config.fullPageTranslationMode = 'all'; runtime.config.display = 1;
        runtime.realTextExtraction = true; runtime.realSourceSnapshots = true;
        document.body.innerHTML = '<main id="feed"><p id="initial">The initial readable English paragraph.</p></main>';
        const main = document.querySelector<HTMLElement>('#feed')!;
        setLayoutBox(document.querySelector<HTMLElement>('#initial')!, 400, 50);
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://bsky.app/profile/bsky.app'),
            adapters: composeSiteAdapters(builtinSiteRulePack, normalizeSiteAdaptationSettings(undefined))});
        autoTranslateEnglishPage(); await finishScheduledWork();
        const card = document.createElement('div'); card.dataset.testid = 'feedItem-by-new.example'; card.setAttribute('role', 'link');
        card.innerHTML = `<div><div></div><div><div></div><div><a id="new-repost" href="/profile/bsky.app" role="link"
            aria-label="Reposted by Bluesky" aria-pressed="false" data-no-underline="1"><svg></svg><div><div>
            <div id="new-label" dir="auto">Reposted by an account with a readable display name</div></div></div></a></div></div>
            <div data-testid="postText" id="new-body">A newly posted sentence with useful readable context.</div></div>`;
        main.append(card);
        const label = document.querySelector<HTMLElement>('#new-label')!, body = document.querySelector<HTMLElement>('#new-body')!;
        setLayoutBox(label, 400, 50); setLayoutBox(body, 400, 50);
        expect(runtime.realCore.shouldStayOriginal(label)).toBe(true);
        TestMutationObserver.instances.at(-1)!.emit([{type: 'childList', target: main, addedNodes: [card], removedNodes: []} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(getTranslationState(label)).toBeUndefined();
        expect(label.querySelector('.fluent-read-bilingual-content')).toBeNull();
        expect(body.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        const bodyState = getTranslationState(body), requestsBeforeRemoval = runtime.requests.mock.calls.length;
        const link = document.querySelector<HTMLElement>('#new-repost')!, icon = link.querySelector('svg')!;
        icon.remove();
        expect(runtime.realCore.shouldStayOriginal(label)).toBe(false);
        TestMutationObserver.instances.at(-1)!.emit([{type: 'childList', target: link, addedNodes: [], removedNodes: [icon]} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(getTranslationState(label)?.phase).toBe('translated');
        expect(label.querySelector('.fluent-read-bilingual-content')).not.toBeNull();
        expect(getTranslationState(body)).toBe(bodyState);
        expect(body.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(runtime.requests).toHaveBeenCalledTimes(requestsBeforeRemoval + 1);
    });

    describe('LinkedIn Pulse reply control dynamic protection', () => {
        const setup = (action: string) => {
            runtime.config.fullPageTranslationMode = 'all'; runtime.config.display = 1;
            runtime.realTextExtraction = true; runtime.realSourceSnapshots = true;
            document.body.innerHTML = `<main><article class="article-main"><div class="comments"><section class="comment">
                <div class="comment__actions"><a id="reply" class="comment__action comment__reply" href="/signup/cold-join" data-feed-action="${action}">
                    <div><icon aria-hidden="true"><svg></svg></icon><span id="label" class="action-btn__button-text">Reply to this comment</span></div>
                </a></div><p id="body" class="comment__text">A readable comment contains <a href="https://example.test/reference">a useful reference</a>.</p>
            </section></div></article></main>`;
            const label = document.querySelector<HTMLElement>('#label')!, link = document.querySelector<HTMLElement>('#reply')!;
            const body = document.querySelector<HTMLElement>('#body')!;
            setLayoutBox(label, 400, 50); setLayoutBox(body, 400, 50);
            runtime.realCore = new TranslationCandidateCore({url: new URL('https://www.linkedin.com/pulse/example-article'),
                adapters: composeSiteAdapters(builtinSiteRulePack, normalizeSiteAdaptationSettings(undefined))});
            return {label, link, body, owner: label.parentElement as HTMLElement};
        };
        const changeAction = (link: HTMLElement, value: string) => {
            const oldValue = link.getAttribute('data-feed-action');
            link.setAttribute('data-feed-action', value);
            TestMutationObserver.instances.at(-1)!.emit([{type: 'attributes', target: link, attributeName: 'data-feed-action', oldValue,
                addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
        };

        it('removes an existing reply translation when its native action becomes protected', async () => {
            const {label, link, body, owner} = setup('readArticle');
            autoTranslateEnglishPage(); await finishScheduledWork();
            expect(getTranslationState(owner)?.phase).toBe('translated');
            const bodyState = getTranslationState(body);
            expect(body.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
            changeAction(link, 'replyToComment'); await finishScheduledWork();
            expect(runtime.realCore!.shouldStayOriginal(label)).toBe(true);
            expect(getTranslationState(owner)).toBeUndefined();
            expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
            expect(getTranslationState(body)).toBe(bodyState);
            expect(body.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        });

        it.each([0, 150])('aborts a pending reply translation and rejects its late response when protection forms (request start %i ms)', async (requestStartDelay) => {
            const {link, owner} = setup('readArticle');
            const pending = deferred<string[]>();
            const replyRequest = vi.fn();
            runtime.requests.mockImplementation(async origins => {
                if (origins.some(origin => origin.includes('Reply to this comment'))) {
                    if (requestStartDelay) await new Promise<void>(resolve => setTimeout(resolve, requestStartDelay));
                    replyRequest(); return pending.promise;
                }
                return origins.map(origin => `译:${origin}`);
            });
            autoTranslateEnglishPage();
            // 准备和派发可跨多个切片；有界等待真实请求开始，再验证取消，不能把固定 71ms 当作已进入 pending。
            await vi.waitFor(() => expect(replyRequest).toHaveBeenCalledOnce(), {timeout: 1_000, interval: 10});
            const state = getTranslationState(owner)!;
            expect(state.phase).toBe('loading');
            changeAction(link, 'replyToComment');
            expect(state.controller.signal.aborted).toBe(true);
            expect(getTranslationState(owner)).toBeUndefined();
            pending.resolve(['迟到译文不得出现']); await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
        });

        it('rediscovers a reply when its action ceases to be protected without redoing comment prose', async () => {
            const {label, link, body, owner} = setup('replyToComment');
            autoTranslateEnglishPage(); await finishScheduledWork();
            expect(getTranslationState(owner)).toBeUndefined();
            const bodyState = getTranslationState(body), requestsBefore = runtime.requests.mock.calls.length;
            expect(body.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
            changeAction(link, 'readArticle'); await finishScheduledWork();
            expect(runtime.realCore!.shouldStayOriginal(label)).toBe(false);
            expect(getTranslationState(owner)?.phase).toBe('translated');
            expect(owner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
            expect(getTranslationState(body)).toBe(bodyState);
            expect(body.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
            expect(runtime.requests).toHaveBeenCalledTimes(requestsBefore + 1);
        });
    });

    it.each([
        ['augment', 'childList'], ['augment', 'attributes'],
        ['focus', 'childList'], ['focus', 'attributes'],
    ] as const)('真实 core 在 %s 规则的无关 %s 后保留已提交仅译文来源槽', async (mode, mutationType) => {
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.display = 0;
        document.body.innerHTML = '<main id="main"><div id="flag" data-ready="yes"></div><p id="prose">Readable commit message <strong>with emphasized English words.</strong></p></main>';
        const main = document.querySelector<HTMLElement>('#main')!;
        const flag = document.querySelector<HTMLElement>('#flag')!;
        const paragraph = document.querySelector<HTMLElement>('#prose')!;
        setLayoutBox(paragraph, 420, 60);
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: compileSiteRulePack({
            version: 1, rules: [{id: 'source-slots', name: 'Source slots', match: {hosts: ['example.com']}, mode,
                ...(mode === 'focus' ? {content: [{css: ['[data-ready="yes"] + p']}]} : {})}],
        })});
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const state = getTranslationState(paragraph)!;
        expect(state.phase).toBe('translated');
        expect(state.singleTextSlotHosts).toHaveLength(2);
        // 普通发现必须继续跳过已有译文；只有状态复验可以使用真实来源 host。
        expect(runtime.realCore.inspect(paragraph).candidate).toBeNull();
        const observer = TestMutationObserver.instances.at(-1)!;
        for (let index = 0; index < 3; index += 1) {
            if (mutationType === 'childList') {
                const unrelated = document.createElement('i');
                main.appendChild(unrelated);
                observer.emit([{type: 'childList', target: main, addedNodes: [unrelated], removedNodes: []} as unknown as MutationRecord]);
            } else {
                const oldValue = flag.getAttribute('class');
                flag.className = `unrelated-${index}`;
                observer.emit([{type: 'attributes', target: flag, attributeName: 'class', oldValue,
                    addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
            }
            expect(getTranslationState(paragraph)).toBe(state);
            await finishScheduledWork();
            expect(getTranslationState(paragraph)).toBe(state);
            expect(state.controller.signal.aborted).toBe(false);
            expect(paragraph.querySelectorAll('.fluent-read-single-slot')).toHaveLength(2);
        }
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        // 关系选择器和通用保护仍以当前宿主为准，不能靠原文相同绕过新的边界。
        const mutationTarget = mode === 'focus' ? flag : main;
        const attributeName = mode === 'focus' ? 'data-ready' : 'translate';
        const oldValue = mutationTarget.getAttribute(attributeName);
        mutationTarget.setAttribute(attributeName, 'no');
        observer.emit([{type: 'attributes', target: mutationTarget, attributeName, oldValue,
            addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
        expect(getTranslationState(paragraph)).toBeUndefined();
        await finishScheduledWork();
        expect(paragraph.querySelectorAll('.fluent-read-single-slot')).toHaveLength(0);
        expect(paragraph.textContent).toBe('Readable commit message with emphasized English words.');
    });

    it.each(['hidden', 'notranslate', 'data-notranslate', 'source-edited', 'source-moved', 'extra-source'] as const)(
        '真实 core 的仅译文范围复验不信任 %s 来源槽', async (change) => {
            runtime.config.fullPageTranslationMode = 'all';
            runtime.config.display = 0;
            document.body.innerHTML = '<main><p>Readable commit message with enough English words.</p></main>';
            const main = document.querySelector<HTMLElement>('main')!;
            const paragraph = document.querySelector<HTMLElement>('p')!;
            setLayoutBox(paragraph, 420, 60);
            runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: compileSiteRulePack({
                version: 1, rules: [{id: 'source-slots', name: 'Source slots', match: {hosts: ['example.com']}, mode: 'augment'}],
            })});
            autoTranslateEnglishPage();
            await finishScheduledWork();
            const state = getTranslationState(paragraph)!;
            const {host, source} = state.singleTextSlotHosts![0]!;
            if (change === 'hidden') host.hidden = true;
            else if (change === 'notranslate') host.classList.add('notranslate');
            else if (change === 'data-notranslate') host.setAttribute('data-notranslate', 'true');
            else if (change === 'source-edited') source.data = 'A newly edited commit message.';
            else if (change === 'source-moved') {
                const replacement = host.cloneNode(false);
                host.replaceWith(replacement);
                replacement.appendChild(source);
            } else host.appendChild(document.createTextNode('Uncaptured additional source.'));
            const unrelated = document.createElement('i');
            main.appendChild(unrelated);
            TestMutationObserver.instances.at(-1)!.emit([{type: 'childList', target: main,
                addedNodes: [unrelated], removedNodes: []} as unknown as MutationRecord]);
            expect(state.controller.signal.aborted).toBe(true);
            expect(getTranslationState(paragraph)).toBeUndefined();
        },
    );

    it('跨 light/ShadowRoot 的 class/style 合并仍立即撤销 shadow 硬边界并保留正文邻居', async () => {
        replaceGlobal('performance', {now: () => Date.now()});
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.display = 1;
        document.body.innerHTML = '<i id="light-flag"></i><p id="light-prose">A light DOM paragraph remains readable.</p><div id="shadow-host"></div>';
        const host = document.querySelector('#shadow-host')!;
        const shadow = host.attachShadow({mode: 'open'});
        shadow.innerHTML = '<i id="shadow-flag"></i><p id="shadow-prose">A shadow DOM paragraph has its own boundary.</p>';
        const light = document.querySelector<HTMLElement>('#light-prose')!;
        const shadowProse = shadow.querySelector<HTMLElement>('#shadow-prose')!;
        const lightFlag = document.querySelector<HTMLElement>('#light-flag')!;
        const shadowFlag = shadow.querySelector<HTMLElement>('#shadow-flag')!;
        [light, shadowProse].forEach(element => setLayoutBox(element, 420, 60));
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: [
            {id: 'tree-independent-full-attributes', matches: () => true,
                decide: () => ({kind: 'pass'}), observedAttributes: null},
        ]});
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const lightState = getTranslationState(light)!;
        const shadowState = getTranslationState(shadowProse)!;
        expect([lightState.phase, shadowState.phase]).toEqual(['translated', 'translated']);
        const observer = TestMutationObserver.instances.at(-1)!;
        expect(observer.observe).toHaveBeenCalledWith(shadow, expect.objectContaining({subtree: true, attributes: true}));
        lightFlag.className = 'host-theme'; shadowFlag.setAttribute('style', 'opacity: 0.9;');
        shadowProse.setAttribute('translate', 'no');
        const timer = vi.spyOn(window, 'setTimeout');
        try {
            observer.emit([
                {type: 'attributes', target: lightFlag, attributeName: 'class', oldValue: null,
                    addedNodes: [], removedNodes: []} as unknown as MutationRecord,
                {type: 'attributes', target: shadowFlag, attributeName: 'style', oldValue: null,
                    addedNodes: [], removedNodes: []} as unknown as MutationRecord,
                {type: 'attributes', target: shadowProse, attributeName: 'translate', oldValue: null,
                    addedNodes: [], removedNodes: []} as unknown as MutationRecord,
            ]);
            expect(shadowState.controller.signal.aborted).toBe(true);
            expect(getTranslationState(shadowProse)).toBeUndefined();
            expect(getTranslationState(light)).toBe(lightState);
            expect(timer.mock.calls.filter(([, delay]) => delay === 500)).toHaveLength(2);
        } finally { timer.mockRestore(); }
        await finishScheduledWork();
        expect(getTranslationState(light)).toBe(lightState);
        expect(getTranslationState(shadowProse)).toBeUndefined();
        expect(light.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(shadowProse.querySelector('[data-fr-translation-owned]')).toBeNull();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
    });

    it.each(['light', 'shadow'] as const)('SPA 切换后 %s 树观察新站点属性，迟到正文可翻译并响应保护变化', async (tree) => {
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.display = 1;
        document.body.innerHTML = '<div id="host"></div>';
        const host = document.querySelector<HTMLElement>('#host')!;
        const root = tree === 'shadow' ? host.attachShadow({mode: 'open'}) : host;
        root.innerHTML = '<i data-ready="no"></i><p>A paragraph becomes readable after the route has changed.</p>';
        const flag = root.querySelector('i')!;
        const paragraph = root.querySelector<HTMLElement>('p')!;
        setLayoutBox(paragraph, 420, 60);
        const adapters = compileSiteRulePack({version: 1, rules: [
            {id: 'before-route', name: 'Before route', match: {hosts: ['example.com'], paths: ['/before*']},
                mode: 'focus', content: [{css: ['.not-yet-readable']}]},
            {id: 'after-route', name: 'After route', match: {hosts: ['example.com'], paths: ['/after*']},
                mode: 'focus', content: [{css: ['[data-ready="yes"] + p']}]},
        ]});
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com/before'), adapters});
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const observer = TestMutationObserver.instances[0]!;
        const observationRoot = tree === 'shadow' ? root : document.documentElement;
        expect(observer.observed.get(observationRoot)?.attributeFilter).not.toContain('data-ready');
        expect(runtime.requests).not.toHaveBeenCalled();

        runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com/after'), adapters});
        resetFullPageTranslationRouteState();
        await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();
        expect(observer.observed.get(observationRoot)?.attributeFilter).toContain('data-ready');
        const changeFlag = (value: string) => {
            const oldValue = flag.getAttribute('data-ready');
            flag.setAttribute('data-ready', value);
            observer.emitRegistered([{type: 'attributes', target: flag, attributeName: 'data-ready', oldValue,
                addedNodes: [], removedNodes: []} as unknown as MutationRecord]);
        };
        changeFlag('yes');
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(paragraph.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        changeFlag('no');
        await finishScheduledWork();
        expect(paragraph.querySelector('[data-fr-translation-owned]')).toBeNull();
        expect(paragraph.textContent).toBe('A paragraph becomes readable after the route has changed.');
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        restoreOriginalContent();
        expect(observer.observed.size).toBe(0);
        changeFlag('yes');
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it('失败 ShadowRoot owner 卸载时清除诊断，重连观察器仍处理同任务排队的活正文与保护变化', async () => {
        runtime.config.fullPageTranslationMode = 'all'; runtime.config.display = 1;
        document.body.innerHTML = '<i id="flag" data-ready="no"></i><p id="live">A live paragraph becomes readable while a failed component is removed.</p>' +
            '<p id="protected">A translated neighbor becomes protected in the same task.</p><div id="failed-host"></div>';
        const host = document.querySelector<HTMLElement>('#failed-host')!, shadow = host.attachShadow({mode: 'open'});
        shadow.innerHTML = '<p>A failed shadow paragraph belongs only to the removed component.</p>';
        const failed = shadow.querySelector<HTMLElement>('p')!, live = document.querySelector<HTMLElement>('#live')!, protectedOwner = document.querySelector<HTMLElement>('#protected')!, flag = document.querySelector('#flag')!;
        [failed, live, protectedOwner].forEach(element => setLayoutBox(element, 420, 60));
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: compileSiteRulePack({version: 1, rules: [
            {id: 'failed-component', name: 'Failed component', match: {hosts: ['example.com']}, mode: 'augment', exclude: ['[data-ready="no"] + p']},
        ]})});
        runtime.requests.mockImplementation(async origins => {
            if (origins[0]!.includes('failed shadow')) throw Object.assign(new Error('Controlled unauthorized response'), {status: 401, kind: 'authentication'});
            return origins.map(origin => `译:${origin}`);
        });
        autoTranslateEnglishPage(); await finishScheduledWork();
        const observer = TestMutationObserver.instances[0]!, failedState = getTranslationState(failed)!, protectedState = getTranslationState(protectedOwner)!;
        expect(failedState.phase).toBe('error'); expect(protectedState.phase).toBe('translated');
        expect(getFullPageTranslationDiagnostic()?.code).toBe('authentication'); expect(runtime.requests).toHaveBeenCalledTimes(2);
        host.remove(); observer.emitRegistered([{type: 'childList', target: document.body, addedNodes: [], removedNodes: [host]} as unknown as MutationRecord]);
        flag.setAttribute('data-ready', 'yes'); protectedOwner.setAttribute('translate', 'no');
        observer.takeRecords.mockReturnValueOnce([
            {type: 'attributes', target: flag, attributeName: 'data-ready', oldValue: 'no', addedNodes: [], removedNodes: []},
            {type: 'attributes', target: protectedOwner, attributeName: 'translate', oldValue: null, addedNodes: [], removedNodes: []},
        ] as unknown as MutationRecord[]);
        // Check protection before the broad 50ms discovery can accidentally repair a dropped record.
        await vi.advanceTimersByTimeAsync(0);
        expect(protectedState.controller.signal.aborted).toBe(true); expect(getTranslationState(protectedOwner)).toBeUndefined();
        expect(protectedOwner.querySelector('[data-fr-translation-owned]')).toBeNull();
        await finishScheduledWork();
        expect(observer.takeRecords).toHaveBeenCalledOnce(); expect(observer.observed.has(shadow)).toBe(false); expect(observer.observed.has(document.documentElement)).toBe(true);
        expect(failedState.controller.signal.aborted).toBe(true); expect(getTranslationState(failed)).toBeUndefined();
        expect(live.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1); expect(runtime.requests).toHaveBeenCalledTimes(3);
        expect(getFullPageTranslationDiagnostic()).toBeUndefined(); expect(getFullPageTranslationProgress().failed).toBe(0); expect(getTranslationToolbarStatus()).toBe('translated');
        runtime.retryCallbacks[0]!(); await finishScheduledWork(); expect(runtime.requests).toHaveBeenCalledTimes(3);
    });

    it('卸载 Shadow DOM 组件释放观察根，保留待送达正文变化，重新插入可继续翻译', async () => {
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.display = 1;
        document.body.innerHTML = '<i id="flag" data-ready="no"></i><p id="late">A live paragraph changes while a component is removed.</p>' +
            '<p id="protected">This paragraph becomes protected in the same task.</p><div id="host"></div>';
        const host = document.querySelector<HTMLElement>('#host')!;
        const shadow = host.attachShadow({mode: 'open'});
        shadow.innerHTML = '<p>A shadow paragraph belongs to a removable component.</p>';
        const paragraph = shadow.querySelector<HTMLElement>('p')!;
        const late = document.querySelector<HTMLElement>('#late')!;
        const protectedParagraph = document.querySelector<HTMLElement>('#protected')!;
        const flag = document.querySelector('#flag')!;
        [paragraph, late, protectedParagraph].forEach(element => setLayoutBox(element, 420, 60));
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: compileSiteRulePack({
            version: 1, rules: [{id: 'component', name: 'Component', match: {hosts: ['example.com']},
                mode: 'augment', exclude: ['[data-ready="no"] + p']}],
        })});
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const observer = TestMutationObserver.instances[0]!;
        const previousState = getTranslationState(paragraph)!;
        const protectedState = getTranslationState(protectedParagraph)!;
        expect(previousState.phase).toBe('translated');
        expect(observer.observed.has(shadow)).toBe(true);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        host.remove();
        observer.emitRegistered([{type: 'childList', target: document.body, addedNodes: [], removedNodes: [host]} as unknown as MutationRecord]);
        // disconnect 会清空原生 observer 队列；清理失效根之前必须接住活页面的这些记录。
        flag.setAttribute('data-ready', 'yes');
        protectedParagraph.setAttribute('translate', 'no');
        observer.takeRecords.mockReturnValueOnce([
            {type: 'attributes', target: flag, attributeName: 'data-ready', oldValue: 'no', addedNodes: [], removedNodes: []},
            {type: 'attributes', target: protectedParagraph, attributeName: 'translate', oldValue: null, addedNodes: [], removedNodes: []},
        ] as unknown as MutationRecord[]);
        // 在 50ms 的发现重扫前检查，避免重扫碰巧修复而掩盖丢失 observer 记录。
        await vi.advanceTimersByTimeAsync(0);
        expect(protectedState.controller.signal.aborted).toBe(true);
        expect(getTranslationState(protectedParagraph)).toBeUndefined();
        expect(protectedParagraph.querySelector('[data-fr-translation-owned]')).toBeNull();
        await finishScheduledWork();
        expect(previousState.controller.signal.aborted).toBe(true);
        expect(getTranslationState(paragraph)).toBeUndefined();
        expect(observer.observed.has(shadow)).toBe(false);
        expect(observer.observed.has(document.documentElement)).toBe(true);
        expect(observer.takeRecords).toHaveBeenCalledOnce();
        expect(late.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(runtime.requests).toHaveBeenCalledTimes(3);

        document.body.appendChild(host);
        observer.emitRegistered([{type: 'childList', target: document.body, addedNodes: [host], removedNodes: []} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(observer.observed.has(shadow)).toBe(true);
        expect(paragraph.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(paragraph.querySelector('.fluent-read-bilingual-content .fluent-read-bilingual-content')).toBeNull();
        restoreOriginalContent();
        expect(observer.observed.size).toBe(0);
        expect(paragraph.textContent).toBe('A shadow paragraph belongs to a removable component.');
        expect(late.textContent).toBe('A live paragraph changes while a component is removed.');
    });

    it.each([[1, 'translated'], [1, 'loading'], [0, 'translated'], [0, 'loading']] as const)(
        'ShadowRoot 顶层兄弟属性变化会发现正文，并取消失去匹配的 display=%s %s 状态', async (display, phase) => {
            runtime.config.fullPageTranslationMode = 'all';
            runtime.config.display = display;
            document.body.innerHTML = '<div id="shadow-host"></div>';
            const host = document.querySelector('#shadow-host')!;
            const shadow = host.attachShadow({mode: 'open'});
            shadow.innerHTML = '<div id="flag" data-ready="no"></div><p id="shadow-prose">The shadow paragraph becomes readable when its sibling is ready.</p>';
            const flag = shadow.querySelector('#flag')!;
            const paragraph = shadow.querySelector<HTMLElement>('#shadow-prose')!;
            setLayoutBox(paragraph, 420, 60);
            runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: compileSiteRulePack({
                version: 1, rules: [{id: 'shadow-sibling', name: 'Shadow sibling', match: {hosts: ['example.com']},
                    mode: 'focus', content: [{css: ['[data-ready="yes"] + p']}]}],
            })});
            const request = deferred<string[]>();
            if (phase === 'loading') runtime.requests.mockReturnValueOnce(request.promise);
            autoTranslateEnglishPage();
            await finishScheduledWork();
            expect(runtime.requests).not.toHaveBeenCalled();
            const observer = TestMutationObserver.instances.at(-1)!;
            expect(observer.observe).toHaveBeenCalledWith(shadow, expect.objectContaining({
                attributeFilter: expect.arrayContaining(['data-ready']),
            }));
            const updateFlag = (value: string) => {
                const oldValue = flag.getAttribute('data-ready');
                flag.setAttribute('data-ready', value);
                observer.emit([{type: 'attributes', target: flag, attributeName: 'data-ready', oldValue,
                    addedNodes: [] as unknown as NodeList, removedNodes: [] as unknown as NodeList,
                } as unknown as MutationRecord]);
            };
            expect(flag.parentElement).toBeNull();
            updateFlag('yes');
            await vi.advanceTimersByTimeAsync(51);
            await waitForRequestCount(1);
            if (phase === 'translated') await finishScheduledWork();
            const state = getTranslationState(paragraph)!;
            expect(state.phase).toBe(phase);
            updateFlag('no');
            expect(state.controller.signal.aborted).toBe(true);
            expect(getTranslationState(paragraph)).toBeUndefined();
            if (phase === 'loading') request.resolve(['This stale result must never be rendered.']);
            await finishScheduledWork();
            expect(paragraph.textContent).toBe('The shadow paragraph becomes readable when its sibling is ready.');
            expect(paragraph.querySelectorAll('[data-fr-translation-owned="true"]')).toHaveLength(0);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        },
    );

    it.each([
        ['light', 'translated'], ['light', 'loading'], ['shadow', 'translated'], ['shadow', 'loading'],
    ] as const)('%s 树中删除选择器所需兄弟节点会取消 %s 正文，恢复兄弟后重新发现', async (tree, phase) => {
        // 本例验证结构资格；让发现时间片与 fake timers 同步，避免宿主 CPU 负载改变候选到达顺序。
        replaceGlobal('performance', {now: () => Date.now()});
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.display = 1;
        document.body.innerHTML = '<div id="host"></div>';
        const host = document.querySelector<HTMLElement>('#host')!;
        const root = tree === 'shadow' ? host.attachShadow({mode: 'open'}) : host;
        root.innerHTML = '<div id="flag" data-ready="yes"></div><p id="prose">A paragraph is readable only while its preceding marker exists.</p>';
        const flag = root.querySelector('#flag')!;
        const paragraph = root.querySelector<HTMLElement>('#prose')!;
        setLayoutBox(paragraph, 420, 60);
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: compileSiteRulePack({
            version: 1, rules: [{id: 'structural-sibling', name: 'Structural sibling', match: {hosts: ['example.com']},
                mode: 'focus', content: [{css: ['[data-ready="yes"] + p']}]}],
        })});
        const request = deferred<string[]>();
        if (phase === 'loading') runtime.requests.mockReturnValueOnce(request.promise);
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(51);
        await waitForRequestCount(1);
        if (phase === 'translated') await finishScheduledWork();
        const state = getTranslationState(paragraph)!;
        expect(state.phase).toBe(phase);
        const observer = TestMutationObserver.instances.at(-1)!;
        flag.remove();
        observer.emit([{type: 'childList', target: root, addedNodes: [] as unknown as NodeList,
            removedNodes: [flag] as unknown as NodeList} as unknown as MutationRecord]);
        expect(state.controller.signal.aborted).toBe(true);
        expect(getTranslationState(paragraph)).toBeUndefined();
        if (phase === 'loading') request.resolve(['A stale translation must not return.']);
        await finishScheduledWork();
        expect(paragraph.querySelectorAll('[data-fr-translation-owned="true"]')).toHaveLength(0);
        expect(paragraph.textContent).toBe('A paragraph is readable only while its preceding marker exists.');
        root.insertBefore(flag, paragraph);
        observer.emit([{type: 'childList', target: root, addedNodes: [flag] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(getTranslationState(paragraph)?.phase).toBe('translated');
        expect(paragraph.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
    });

    it('自定义 id 属性改变会取消在途目标，迟到结果不能跨越新边界提交', async () => {
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="published">Pending published sentence.</p>';
        const paragraph = document.querySelector<HTMLElement>('p')!;
        setLayoutBox(paragraph, 400, 50);
        runtime.adapters = [{id: 'site', matches: () => true, decide: () => ({kind: 'pass'}), observedAttributes: ['id']}];
        runtime.candidates = [{element: paragraph, kind: 'content', reason: 'site:content'}];
        runtime.candidateEligible.mockImplementation((element) => element.id === 'published');
        const request = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => request.promise);
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(51);
        await waitForRequestCount(1);
        const previous = getTranslationState(paragraph)!;
        expect(previous.phase).toBe('loading');
        paragraph.id = 'draft';
        TestMutationObserver.instances.at(-1)!.emit([{
            type: 'attributes', target: paragraph, attributeName: 'id', oldValue: 'published',
            addedNodes: [] as unknown as NodeList, removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        expect(previous.controller.signal.aborted).toBe(true);
        request.resolve(['迟到译文']);
        await finishScheduledWork();
        expect(getTranslationState(paragraph)).toBeUndefined();
        expect(paragraph.textContent).toBe('Pending published sentence.');
        expect(paragraph.querySelectorAll('[data-fr-translation-owned="true"]')).toHaveLength(0);
    });

    it('无法穷举选择器依赖时观察所有属性，并重新发现受兄弟状态影响的正文', async () => {
        // 广域重扫冷却与测试时钟必须同步，不能让假计时器等待真实时间流逝。
        replaceGlobal('performance', {now: () => Date.now()});
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<div id="trigger" data-switch="off"></div><section><p>Newly readable sentence.</p></section>';
        const trigger = document.querySelector('#trigger')!;
        const paragraph = document.querySelector<HTMLElement>('p')!;
        setLayoutBox(paragraph, 400, 50);
        runtime.adapters = [{id: 'complex', matches: () => true, decide: () => ({kind: 'pass'}), observedAttributes: null}];
        runtime.candidates = [{element: paragraph, kind: 'content', reason: 'site:content'}];
        runtime.candidateEligible.mockImplementation(() => trigger.getAttribute('data-switch') === 'on');
        runtime.ignoreMutation.mockReturnValue(true);
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const mutationObserver = TestMutationObserver.instances.at(-1)!;
        expect(mutationObserver.observe.mock.calls[0]![1]).not.toHaveProperty('attributeFilter');
        expect(runtime.requests).not.toHaveBeenCalled();
        trigger.setAttribute('data-switch', 'on');
        mutationObserver.emit([{
            type: 'attributes', target: trigger, attributeName: 'data-switch', oldValue: 'off',
            addedNodes: [] as unknown as NodeList, removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(singleTranslationText(paragraph)).toBe('译:Newly readable sentence.');
    });

    it("控件翻译提交后的 spinner 记录不会取消刚完成的 generation", async () => {
        document.body.innerHTML = '<button id="save"><span aria-hidden="true">★</span><span>Save changes</span></button>';
        const button = document.querySelector<HTMLElement>('#save')!;
        const source = button.lastElementChild!.firstChild as Text;
        setLayoutBox(button, 160, 32);
        runtime.candidates = [{element: button, kind: 'control', reason: 'button'}];
        const pendingRequest = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => pendingRequest.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(button, true);
        await waitForRequestCount(1);

        await vi.advanceTimersByTimeAsync(180); // 慢请求才挂载段内 loading。
        const state = getTranslationState(button)!;
        const spinner = state.spinner!;
        expect(state.phase).toBe('loading');
        TestMutationObserver.instances.at(-1)!.emit([{
            type: 'childList', target: button,
            addedNodes: [spinner] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        expect(state.controller.signal.aborted).toBe(false);
        pendingRequest.resolve(['保存更改']);
        for (let attempt = 0; attempt < 20 && state.phase === 'loading'; attempt += 1) {
            await Promise.resolve();
            await vi.advanceTimersByTimeAsync(1);
        }
        expect(state.phase).toBe('translated');
        expect(state.spinner).toBeUndefined();
        expect(state.settledSpinner).toBe(spinner);
        expect(source.data).toBe('保存更改');

        TestMutationObserver.instances.at(-1)!.emit([
            {
                type: 'childList', target: button,
                addedNodes: [spinner] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            },
            {
                type: 'childList', target: button,
                addedNodes: [] as unknown as NodeList,
                removedNodes: [spinner] as unknown as NodeList,
            },
            {
                type: 'characterData', target: source,
                addedNodes: [] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            },
        ] as unknown as MutationRecord[]);
        await vi.advanceTimersByTimeAsync(600);

        expect(getTranslationState(button)).toBe(state);
        expect(state.controller.signal.aborted).toBe(false);
        expect(source.data).toBe('保存更改');
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it("仅译文内容提交后的延迟 spinner removal 不会失效 AI 上下文缓存", async () => {
        runtime.config.service = 'ai';
        runtime.config.model.ai = 'ai-model';
        runtime.config.enableAIContext = true;
        const sourceText = 'The same cached paragraph.';
        document.body.innerHTML = `<p id="first">${sourceText}</p><p id="second">${sourceText}</p>`;
        const first = document.querySelector<HTMLElement>('#first')!;
        const second = document.querySelector<HTMLElement>('#second')!;
        [first, second].forEach((node) => setLayoutBox(node, 500, 60));
        runtime.candidates = [first, second].map((element) => ({
            element,
            kind: 'content' as const,
            reason: 'paragraph',
        }));
        const pendingRequest = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => pendingRequest.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const visibilityObserver = TestIntersectionObserver.instances[0]!;
        visibilityObserver.emit(first, true);
        await waitForRequestCount(1);

        await vi.advanceTimersByTimeAsync(180); // 慢请求才挂载段内 loading。
        const loadingState = getTranslationState(first)!;
        const loadingSpinner = loadingState.spinner!;
        TestMutationObserver.instances.at(-1)!.emit([{
            type: 'childList', target: first,
            addedNodes: [loadingSpinner] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        expect(loadingState.controller.signal.aborted).toBe(false);
        pendingRequest.resolve([`译:${sourceText}`]);
        await finishScheduledWork();

        const firstState = getTranslationState(first)!;
        const settledSpinner = firstState.settledSpinner!;
        expect(firstState).toMatchObject({phase: 'translated', mode: 'single'});
        expect(firstState.spinner).toBeUndefined();
        expect(settledSpinner.isConnected).toBe(false);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        TestMutationObserver.instances.at(-1)!.emit([{
            type: 'childList', target: first,
            addedNodes: [] as unknown as NodeList,
            removedNodes: [settledSpinner] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await vi.advanceTimersByTimeAsync(600);

        expect(getTranslationState(first)).toBe(firstState);
        visibilityObserver.emit(second, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(singleTranslationText(second)).toBe(`译:${sourceText}`);
    });

    it.each([true, false])('provider 等待期间顺序变化立即生效并沿用会话换行 %s', async (frozen) => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.longParagraphLineBreakEnabled = frozen;
        runtime.config.translationBeforeOriginal = frozen;
        document.body.innerHTML = '<p id="display-snapshot">This paragraph keeps the display settings selected when translation started.</p>';
        const paragraph = document.querySelector<HTMLElement>('p')!;
        const source = paragraph.firstChild;
        setLayoutBox(paragraph, 600, 80);
        runtime.candidates = [{element: paragraph, kind: 'content', reason: 'paragraph'}];
        const pending = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(pending.promise);
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        await waitForRequestCount(1);
        runtime.config.longParagraphLineBreakEnabled = !frozen;
        runtime.config.translationBeforeOriginal = !frozen;
        pending.resolve(['保持开始翻译时选择的展示设置。']);
        await finishScheduledWork();
        expect(runtime.renderOptions.at(-1)).toMatchObject({
            longParagraphLineBreak: frozen, translationBeforeOriginal: !frozen,
        });
        const state = getTranslationState(paragraph)!;
        expect(state.bilingualReplay).toMatchObject({longParagraphLineBreak: frozen, translationBeforeOriginal: !frozen});
        expect(state.bilingualBeforeSource).toBe(!frozen);
        expect(paragraph.contains(source)).toBe(true);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it('展示选项改变操作身份，但复用同一原文的 provider 结果', async () => {
        const session = {active: true, translationSlotCache: new Map(), translationRequestCache: new Map()};
        const original = captureFullPageTranslationConfig();
        runtime.config.longParagraphLineBreakEnabled = true;
        runtime.config.translationBeforeOriginal = true;
        const changed = captureFullPageTranslationConfig();
        expect(getTranslationInvocationIdentity(original)).not.toBe(getTranslationInvocationIdentity(changed));
        await expect(translateTextSlots(['Display-only change'], original, undefined, undefined, session))
            .resolves.toEqual(['译:Display-only change']);
        await expect(translateTextSlots(['Display-only change'], changed, undefined, undefined, session))
            .resolves.toEqual(['译:Display-only change']);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        clearFullPageTranslationRequestCache(session);
    });

    it('请求配置快照解析自定义模型并冻结单/双语展示模式', () => {
        runtime.config.model.microsoft = 'custom';
        runtime.config.customModel.microsoft = 'session-model';
        runtime.config.modelThinking.microsoft = {'session-model': true};
        runtime.config.display = 1;
        expect(captureFullPageTranslationConfig()).toMatchObject({
            service: 'microsoft',
            model: 'session-model',
            thinking: true,
            sourceLanguage: 'en',
            targetLanguage: 'zh',
            useCache: true,
            enableAIContext: false,
            enableAIMultiSegment: false,
            aiMultiSegmentMaxSegments: 8,
            aiMultiSegmentMaxCharacters: 2_000,
            displayMode: 'bilingual',
        });
        runtime.config.display = 0;
        expect(captureFullPageTranslationConfig().displayMode).toBe('single');

        expect(captureFullPageTranslationConfig({
            service: 'freeTranslation',
            model: 'profile-model',
            targetLanguage: 'ja',
            displayMode: 'bilingual',
        })).toMatchObject({
            service: 'freeTranslation',
            model: 'profile-model',
            sourceLanguage: 'en',
            targetLanguage: 'ja',
            displayMode: 'bilingual',
        });
    });

    it('排除语言冻结到会话，富文本槽保留原文且只请求相邻外语', async () => {
        runtime.config.excludedLanguages = ['zh-Hant', 'ja'];
        const first = captureFullPageTranslationConfig();
        runtime.config.excludedLanguages.push('fr');
        expect(first.excludedLanguages).toEqual(['zh-Hant', 'ja']);
        expect(Object.isFrozen(first.excludedLanguages)).toBe(true);
        expect(getTranslationInvocationIdentity(first)).not.toBe(getTranslationInvocationIdentity(captureFullPageTranslationConfig()));
        const traditional = '這個軟體讀取文件並翻譯這個頁面上的語言。';
        const english = 'This paragraph needs translation.';
        const result = await translateTextSlots([traditional, english, 'これは日本語です。'], first);
        expect(result).toEqual([traditional, `译:${english}`, 'これは日本語です。']);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(runtime.requests).toHaveBeenCalledWith([english]);
        runtime.requests.mockClear();
        expect(await translateTextSlots([traditional], first)).toEqual([traditional]);
        expect(runtime.requests).not.toHaveBeenCalled();
        const session = {active: true, translationSlotCache: new Map(), translationRequestCache: new Map(),
            requestSignal: new AbortController().signal};
        await translateTextSlots([traditional, english], first, undefined, undefined, session);
        const cleared = {...first, excludedLanguages: []};
        expect(await translateTextSlots([traditional, english], cleared, undefined, undefined, session))
            .toEqual([`译:${traditional}`, `译:${english}`]);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        clearFullPageTranslationRequestCache(session);
    });

    it('真实语言识别：同目标段落零请求，外语段落翻译—恢复—再翻译，动态改写、目标与排除语言变化后重新识别', async () => {
        const actualDetect = await vi.importActual<typeof import('@/src/core/language/detect')>('@/src/core/language/detect');
        runtime.clearlyTargetLanguage.mockImplementation(actualDetect.shouldSkipTranslationForTarget);
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.to = 'de';
        const german = 'Dieser deutsche Absatz beschreibt die verschiedenen Einstellungen der Anwendung und die automatische Übersetzung.';
        const english = 'This English paragraph still needs a German translation for the reader.';
        const russian = 'Добро пожаловать на наш сайт.';
        document.body.innerHTML = `<main><p id="de">${german}</p><p id="en">${english}</p><p id="ru">${russian}</p></main>`;
        const [de, en, ru] = ['#de', '#en', '#ru'].map(selector => document.querySelector<HTMLElement>(selector)!);
        for (const element of [de, en, ru]) setLayoutBox(element!, 600, 60);
        runtime.candidates = [de!, en!, ru!].map(element => ({element, kind: 'content', reason: 'paragraph'}));
        const translations = (element: HTMLElement) => element.querySelectorAll('.fluent-read-bilingual-content').length;

        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests.mock.calls.flat(2).sort()).toEqual([english, russian].sort());
        expect([translations(de!), translations(en!), translations(ru!)]).toEqual([0, 1, 1]);

        restoreOriginalContent();
        expect(document.querySelector('[data-fr-translation-owned]')).toBeNull();
        expect(de!.textContent).toBe(german);
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests.mock.calls.flat(2)).not.toContain(german);
        expect([translations(de!), translations(en!), translations(ru!)]).toEqual([0, 1, 1]);

        // 页面把同目标段落改写为外语：必须以新文本重新识别，不能沿用旧的“无需翻译”结论。
        const rewritten = 'The German paragraph was replaced by English text that must now be translated.';
        de!.firstChild!.nodeValue = rewritten;
        TestMutationObserver.instances.at(-1)!.emit([{type: 'characterData', target: de!.firstChild,
            addedNodes: [] as unknown as NodeList, removedNodes: [] as unknown as NodeList} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(runtime.requests.mock.calls.flat(2)).toContain(rewritten);
        expect(translations(de!)).toBe(1);

        restoreOriginalContent();
        runtime.requests.mockClear();
        runtime.config.to = 'en';
        runtime.config.excludedLanguages = ['ru'];
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();
        expect(document.querySelector('[data-fr-translation-owned]')).toBeNull();

        restoreOriginalContent();
        runtime.config.excludedLanguages = [];
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests.mock.calls.flat(2)).toEqual([russian]);
        expect([translations(de!), translations(en!), translations(ru!)]).toEqual([0, 0, 1]);
    });

    it.each([
        ['code', '当前 <code>SDK</code> 的并发队列由 <strong>arbiter token gate</strong> 负责入场，每个实际请求完成后释放槽位。'],
        ['strong', '当前 <strong>SDK</strong> 的并发队列由 <strong>arbiter token gate</strong> 负责入场，每个实际请求完成后释放槽位。'],
        ['camel-case-code', '后台 <code>messageRouter</code> 只从 <strong>origin</strong> 接收可信元数据，并让 <strong>session</strong> 状态保持独立。'],
        ...[...technicalPr906Posts, ...productionReleaseCases].map((source, index) => [`technical-paragraph-${index + 1}-split`, (() => {
            let ordinal = 0;
            // 重现生产浏览器夹具的包装边界：Key 与集合会成为不同 Text 片段。
            return source.replace(/[A-Za-z][A-Za-z0-9_]*(?:[ +→][A-Za-z][A-Za-z0-9_]*)*/gu, token => {
                const tag = ordinal++ % 2 ? 'strong' : 'code';
                return `<${tag}>${token}</${tag}>`;
            });
        })()]),
    ])('真实候选、文本提取与语言识别：%s 行内包装不让中文技术段落重复请求，相邻外语仍请求', async (_kind, markup) => {
        const actualDetect = await vi.importActual<typeof import('@/src/core/language/detect')>('@/src/core/language/detect');
        runtime.clearlyTargetLanguage.mockImplementation(actualDetect.shouldSkipTranslationForTarget);
        runtime.realTextExtraction = true;
        runtime.config.display = 1;
        runtime.config.from = 'auto';
        runtime.config.to = 'zh-Hans';
        runtime.config.useCache = false;
        runtime.config.fullPageTranslationMode = 'all';
        const english = 'This neighboring paragraph still needs a translation for the reader.';
        document.body.innerHTML = `<main><p id="technical">${markup}</p><p id="foreign">${english}</p></main>`;
        const technical = document.querySelector<HTMLElement>('#technical')!;
        const foreign = document.querySelector<HTMLElement>('#foreign')!;
        [technical, foreign].forEach(element => setLayoutBox(element, 600, 80));
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: []});
        expect(runtime.realCore.inspect(technical).candidate?.element).toBe(technical);
        const originalMarkup = technical.innerHTML;

        for (let pass = 0; pass < 2; pass += 1) {
            runtime.requests.mockClear();
            autoTranslateEnglishPage();
            await finishScheduledWork();
            expect(runtime.requests.mock.calls.flat(2)).toEqual([english]);
            expect(technical.querySelector('[data-fr-translation-owned]')).toBeNull();
            expect(technical.innerHTML).toBe(originalMarkup);
            expect(foreign.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
            restoreOriginalContent();
            expect(technical.innerHTML).toBe(originalMarkup);
            expect(foreign.textContent).toBe(english);
        }
    });

    it.each(['hidden', 'notranslate', 'sibling'] as const)(
        '真实候选语言上下文不借用 %s code 的锚点，可译槽与行内代码边界保持独立',
        async protection => {
            const actualDetect = await vi.importActual<typeof import('@/src/core/language/detect')>('@/src/core/language/detect');
            runtime.clearlyTargetLanguage.mockImplementation(actualDetect.shouldSkipTranslationForTarget);
            runtime.realTextExtraction = true;
            runtime.config.display = 1;
            runtime.config.from = 'auto';
            runtime.config.to = 'zh-Hans';
            runtime.config.useCache = false;
            runtime.config.fullPageTranslationMode = 'all';
            const source = '这里的并发队列需要 arbiter token gate 负责入场，每个请求完成后释放槽位。';
            const protectedCode = protection === 'hidden' ? '<span hidden><code>SDK</code></span>'
                : protection === 'notranslate' ? '<code class="notranslate">SDK</code>' : '';
            const sibling = protection === 'sibling' ? '<p id="unrelated"><code>SDK</code></p>' : '';
            document.body.innerHTML = `<main><p id="technical">${source}${protectedCode}</p>${sibling}</main>`;
            const technical = document.querySelector<HTMLElement>('#technical')!;
            setLayoutBox(technical, 600, 80);
            runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: []});

            autoTranslateEnglishPage();
            await finishScheduledWork();
            expect(runtime.requests.mock.calls.flat(2)).toEqual([source]);
            expect(technical.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
            expect(document.querySelector('code')?.textContent).toBe('SDK');
            restoreOriginalContent();
            expect(technical.textContent).toBe(source + (protection === 'sibling' ? '' : 'SDK'));
        },
    );

    it.each(['server status', '日本国立大学'])(
        '受保护 code 不提供中文正文证据，可译外语正文 %s 仍请求',
        async source => {
            const actualDetect = await vi.importActual<typeof import('@/src/core/language/detect')>('@/src/core/language/detect');
            runtime.clearlyTargetLanguage.mockImplementation(actualDetect.shouldSkipTranslationForTarget);
            runtime.realTextExtraction = true;
            runtime.config.display = 1;
            runtime.config.from = 'auto';
            runtime.config.to = 'zh-Hans';
            runtime.config.useCache = false;
            runtime.config.fullPageTranslationMode = 'all';
            const protectedSource = '当前 SDK 的连接配置与运行状态正常';
            document.body.innerHTML = `<main><p id="foreign"><code>${protectedSource}</code>${source}</p></main>`;
            const foreign = document.querySelector<HTMLElement>('#foreign')!;
            setLayoutBox(foreign, 600, 80);
            runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: []});

            autoTranslateEnglishPage();
            await finishScheduledWork();
            expect(runtime.requests.mock.calls.flat(2)).toEqual([source]);
            expect(foreign.querySelector('code')?.textContent).toBe(protectedSource);
            expect(foreign.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        },
    );

    it.each([
        '<code>This application now loads all settings and connects to the server.</code>',
        '<code>The</code> <code>and</code> <code>with</code> <code>this</code> <code>for</code> <code>the</code> ',
    ])('受保护英语 code %s 不能使外部 Hola 免于翻译', async markup => {
        const actualDetect = await vi.importActual<typeof import('@/src/core/language/detect')>('@/src/core/language/detect');
        runtime.clearlyTargetLanguage.mockImplementation(actualDetect.shouldSkipTranslationForTarget);
        runtime.realTextExtraction = true;
        runtime.config.display = 1;
        runtime.config.from = 'auto';
        runtime.config.to = 'en';
        runtime.config.useCache = false;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = `<main><p id="foreign">${markup}Hola</p></main>`;
        const foreign = document.querySelector<HTMLElement>('#foreign')!;
        setLayoutBox(foreign, 600, 80);
        runtime.realCore = new TranslationCandidateCore({url: new URL('https://example.com'), adapters: []});

        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests.mock.calls.flat(2)).toEqual([markup.endsWith(' ') ? ' Hola' : 'Hola']);
        expect(foreign.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        restoreOriginalContent();
        expect(foreign.innerHTML).toBe(`${markup}Hola`);
    });

    it('真实语言识别：外语请求在途时恢复原文会取消，失败后重试只请求外语段落', async () => {
        const actualDetect = await vi.importActual<typeof import('@/src/core/language/detect')>('@/src/core/language/detect');
        runtime.clearlyTargetLanguage.mockImplementation(actualDetect.shouldSkipTranslationForTarget);
        runtime.config.display = 1;
        runtime.config.to = 'ja';
        const japanese = 'GPT-6 Sol の新しいモデルを発表しました。';
        const english = 'This English paragraph needs a Japanese translation.';
        document.body.innerHTML = `<main><p id="ja">${japanese}</p><p id="en">${english}</p></main>`;
        const ja = document.querySelector<HTMLElement>('#ja')!;
        const en = document.querySelector<HTMLElement>('#en')!;
        runtime.candidates = [ja, en].map(element => ({element, kind: 'content', reason: 'paragraph'}));

        translateBilingualFixture(ja, false);
        await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();
        expect(getTranslationState(ja)).toBeUndefined();

        const inFlight = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(inFlight.promise);
        translateBilingualFixture(en, false);
        await vi.advanceTimersByTimeAsync(1);
        await waitForRequestCount(1);
        const pending = getTranslationState(en)!;
        restoreOriginalContent();
        expect(pending.controller.signal.aborted).toBe(true);
        inFlight.resolve(['迟到的译文']);
        await finishScheduledWork();
        expect(en.textContent).toBe(english);

        runtime.requests.mockRejectedValueOnce(new Error('provider unavailable'));
        translateBilingualFixture(en, false);
        await finishScheduledWork();
        expect(getTranslationState(en)?.phase).toBe('error');
        runtime.retryCallbacks.at(-1)!();
        await finishScheduledWork();
        expect(runtime.requests.mock.calls.flat(2)).toEqual([english, english, english]);
        expect(getTranslationState(en)?.phase).toBe('translated');
        expect(ja.querySelector('[data-fr-translation-owned]')).toBeNull();
    });

    it('全文术语快照复制选库数组，版本或选择不同不能复用会话结果', async () => {
        const ids = ['technical'];
        const first = captureFullPageTranslationConfig({glossaryIds: ids});
        ids.push('later');
        expect(first.glossaryIds).toEqual(['technical']);
        expect(Object.isFrozen(first.glossaryIds)).toBe(true);
        const second = {...first, glossaryRevision: `glossary-v1:${'a'.repeat(64)}`};
        const disabled = {...second, glossaryIds: []};
        expect(getTranslationInvocationIdentity(first)).not.toBe(getTranslationInvocationIdentity(second));
        expect(getTranslationInvocationIdentity(second)).not.toBe(getTranslationInvocationIdentity(disabled));
        const session = {active: true, translationSlotCache: new Map(), translationRequestCache: new Map()};
        await translateTextSlots(['agent'], first, undefined, undefined, session);
        await translateTextSlots(['agent'], first, undefined, undefined, session);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        await translateTextSlots(['agent'], second, undefined, undefined, session);
        await translateTextSlots(['agent'], disabled, undefined, undefined, session);
        expect(runtime.requests).toHaveBeenCalledTimes(3);
        expect(runtime.requestOptions.map(options => options.glossaryIds)).toEqual([['technical'], ['technical'], []]);
        clearFullPageTranslationRequestCache(session);
    });

    it('悬停快捷方案把独立服务、模型、语言和显示方式冻结到请求', async () => {
        document.body.innerHTML = '<p id="profile-target">Translate this with the selected profile.</p>';
        const paragraph = document.querySelector<HTMLElement>('#profile-target')!;
        const candidate = {element: paragraph, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;

        handleTranslation(20, 20, {
            profileId: 'hover-profile',
            service: 'freeTranslation',
            model: 'profile-model',
            targetLanguage: 'ja',
            displayMode: 'bilingual',
        });
        await finishScheduledWork();

        expect(runtime.requestOptions.at(-1)).toMatchObject({
            serviceOverride: 'freeTranslation',
            modelOverride: 'profile-model',
            sourceLanguage: 'en',
            targetLanguage: 'ja',
        });
        expect(paragraph.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
    });

    it('同一目标可由另一个快捷方案直接切换模型和显示方式', async () => {
        document.body.innerHTML = '<p id="profile-switch">Switch this translated paragraph.</p>';
        const paragraph = document.querySelector<HTMLElement>('#profile-switch')!;
        const candidate = {element: paragraph, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;

        handleTranslation(20, 20, {
            profileId: 'hover-a', service: 'freeTranslation', model: 'model-a',
            targetLanguage: 'ja', displayMode: 'bilingual',
        });
        await finishScheduledWork();
        handleTranslation(20, 20, {
            profileId: 'hover-b', service: 'freeTranslation', model: 'model-b',
            targetLanguage: 'fr', displayMode: 'single',
        });
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requestOptions.at(-1)).toMatchObject({
            serviceOverride: 'freeTranslation', modelOverride: 'model-b', targetLanguage: 'fr',
        });
        expect(getTranslationState(paragraph)).toMatchObject({phase: 'translated', mode: 'single'});
        expect(paragraph.querySelector('.fluent-read-bilingual-content')).toBeNull();
    });

    it('加载中的快捷方案可被另一方案抢占，旧请求晚到也不会覆盖新结果', async () => {
        document.body.innerHTML = '<p id="profile-race">Switch this request while it is still loading.</p>';
        const paragraph = document.querySelector<HTMLElement>('#profile-race')!;
        const candidate = {element: paragraph, kind: 'content' as const, reason: 'paragraph'};
        const firstRequest = deferred<string[]>();
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;
        runtime.requests.mockImplementationOnce(() => firstRequest.promise);

        handleTranslation(20, 20, {
            profileId: 'hover-loading-a', service: 'freeTranslation', model: 'model-a',
            targetLanguage: 'ja', displayMode: 'bilingual',
        });
        await vi.advanceTimersByTimeAsync(0);
        await Promise.resolve();
        const firstState = getTranslationState(paragraph)!;
        expect(firstState.phase).toBe('loading');

        handleTranslation(20, 20, {
            profileId: 'hover-loading-b', service: 'freeTranslation', model: 'model-b',
            targetLanguage: 'fr', displayMode: 'single',
        });
        await finishScheduledWork();

        expect(firstState.controller.signal.aborted).toBe(true);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requestOptions.at(-1)).toMatchObject({modelOverride: 'model-b', targetLanguage: 'fr'});
        expect(getTranslationState(paragraph)).toMatchObject({phase: 'translated', mode: 'single'});

        firstRequest.resolve(['旧方案译文']);
        await finishScheduledWork();
        expect(paragraph.textContent).not.toContain('旧方案译文');
        expect(getTranslationState(paragraph)).toMatchObject({phase: 'translated', mode: 'single'});
    });

    it('全文旧请求晚到不会注销快捷方案的新会话索引', async () => {
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<article id="ancestor"><p id="indexed-race">Keep the newest target indexed.</p></article>';
        const ancestor = document.querySelector<HTMLElement>('#ancestor')!;
        const paragraph = document.querySelector<HTMLElement>('#indexed-race')!;
        const candidate = {element: paragraph, kind: 'content' as const, reason: 'paragraph'};
        const firstRequest = deferred<string[]>();
        setLayoutBox(paragraph, 620, 96);
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;
        runtime.requests.mockImplementationOnce(() => firstRequest.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(51);
        await Promise.resolve();
        const firstState = getTranslationState(paragraph)!;
        expect(firstState.phase).toBe('loading');

        handleTranslation(20, 20, {
            profileId: 'hover-index-owner', service: 'freeTranslation', model: 'model-b',
            targetLanguage: 'fr', displayMode: 'single',
        });
        await finishScheduledWork();
        expect(firstState.controller.signal.aborted).toBe(true);
        expect(getTranslationState(paragraph)).toMatchObject({phase: 'translated', mode: 'single'});

        firstRequest.resolve(['过期全文译文']);
        await finishScheduledWork();
        expect(paragraph.textContent).not.toContain('过期全文译文');
        expect(getTranslationState(paragraph)).toMatchObject({phase: 'translated', mode: 'single'});

        ancestor.setAttribute('translate', 'no');
        TestMutationObserver.instances.at(-1)!.emit([{
            type: 'attributes',
            target: ancestor,
            attributeName: 'translate',
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();

        expect(getTranslationState(paragraph)).toBeUndefined();
        expect(paragraph.textContent).toBe('Keep the newest target indexed.');
    });

    it('仅译文 slot 遮住 core 候选时，同方案仍可恢复且不同方案可直接切换', async () => {
        document.body.innerHTML = '<p id="single-profile-switch">Restore or switch this translation.</p>';
        const paragraph = document.querySelector<HTMLElement>('#single-profile-switch')!;
        const candidate = {element: paragraph, kind: 'content' as const, reason: 'paragraph'};
        const firstInvocation = {
            profileId: 'hover-single-a', service: 'freeTranslation', model: 'model-a',
            targetLanguage: 'ja', displayMode: 'single' as const,
        };
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;

        handleTranslation(20, 20, firstInvocation);
        await finishScheduledWork();
        let slot = paragraph.querySelector<HTMLElement>('.fluent-read-single-slot')!;
        Object.defineProperty(document, 'elementsFromPoint', {configurable: true, value: () => [slot, paragraph]});
        runtime.pointCandidate = null;
        handleTranslation(20, 20, firstInvocation);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(getTranslationState(paragraph)).toBeUndefined();
        expect(paragraph.textContent).toBe('Restore or switch this translation.');

        runtime.pointCandidate = candidate;
        handleTranslation(20, 20, firstInvocation);
        await finishScheduledWork();
        slot = paragraph.querySelector<HTMLElement>('.fluent-read-single-slot')!;
        runtime.pointCandidate = null;
        handleTranslation(20, 20, {
            ...firstInvocation, profileId: 'hover-bilingual-b', model: 'model-b',
            targetLanguage: 'fr', displayMode: 'bilingual',
        });
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(3);
        expect(runtime.requestOptions.at(-1)).toMatchObject({modelOverride: 'model-b', targetLanguage: 'fr'});
        expect(getTranslationState(paragraph)).toMatchObject({phase: 'translated', mode: 'bilingual'});
    });

    it('issue #518 在本地保留尚未排版的公式，缺失译文不提交不完整结果', async () => {
        const snapshot = translationSnapshot({service: 'custom-provider', model: ''});
        const formulaSource = 'Read $$$b_i = b_{i+k-1} = 1$$$ and $$$0$$$ now.';
        expect(await translateTextSlots([formulaSource, '$$$x$$$'], snapshot)).toEqual([
            '译:Read $$$b_i = b_{i+k-1} = 1$$$ 译:and $$$0$$$ 译:now.', '$$$x$$$',
        ]);
        expect(runtime.requests.mock.calls.flat(2).join(' ')).not.toContain('b_i');
        runtime.requests.mockClear();
        expect(await translateTextSlots(['$$$x$$$', undefined as never], snapshot)).toEqual(['$$$x$$$', '']);
        runtime.requests.mockResolvedValueOnce([]);
        expect(await translateTextSlots(['Read $$$x$$$'], translationSnapshot())).toEqual([]);
        expect(await translateTextSlots(['Cost $5, unmatched $$$x and $$$$y$$$$'], snapshot))
            .toEqual(['译:Cost $5, unmatched $$$x and $$$$y$$$$']);
    });

    it('文本槽请求覆盖空输入、非批量单槽、结构化解析和逐槽回退', async () => {
        const snapshot = translationSnapshot({service: 'custom-provider', model: ''});
        expect(await translateTextSlots([], snapshot)).toEqual([]);

        expect(await translateTextSlots(['Single'], snapshot)).toEqual(['译:Single']);
        expect(runtime.requestOptions.at(-1)).toMatchObject({
            serviceOverride: 'custom-provider',
            modelOverride: undefined,
            sourceLanguage: 'en',
            targetLanguage: 'zh',
        });

        runtime.parsedSlots = ['结构一', '结构二'];
        expect(await translateTextSlots(['One', 'Two'], snapshot)).toEqual(['结构一', '结构二']);

        runtime.parsedSlots = null;
        runtime.nativeBatchEnabled = false;
        runtime.requests.mockClear();
        expect(await translateTextSlots(['One', undefined as never], snapshot)).toEqual(['译:One', '译:']);
        expect(runtime.requests).toHaveBeenCalledTimes(3);
        expect(await translateTextSlots([undefined as never], snapshot)).toEqual(['译:']);
    });

    it('调用身份区分 AI 上下文和跨段合批开关，但不受本地缓存开关影响', () => {
        const baseline = translationSnapshot();
        expect(getTranslationInvocationIdentity({...baseline, enableAIContext: true}))
            .not.toBe(getTranslationInvocationIdentity(baseline));
        expect(getTranslationInvocationIdentity({...baseline, enableAIMultiSegment: true}))
            .not.toBe(getTranslationInvocationIdentity(baseline));
        expect(getTranslationInvocationIdentity({...baseline, useCache: false}))
            .toBe(getTranslationInvocationIdentity(baseline));
    });

    it.each(['auto', 'en'])('本地模型逐槽翻译短链接，以段落检测语言且尊重显式 %s', async (sourceLanguage) => {
        const origins = ['When switching between different filaments for printing, the printer flushes the remaining material. ', 'Reduce Waste during Filament Change'];
        await expect(translateTextSlots(origins, translationSnapshot({
            service: 'localTranslation', sourceLanguage,
        }))).resolves.toEqual(origins.map((text) => `译:${text}`));
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        for (const options of runtime.requestOptions) {
            if (sourceLanguage === 'auto') {
                expect(options).toMatchObject({sourceLanguageDetectionText: origins.join('\n')});
            } else {
                expect(options).not.toHaveProperty('sourceLanguageDetectionText');
            }
        }
    });

    it('Chrome auto 逐槽翻译只借用纯文本整段检测来源，不发送槽标记', async () => {
        const origins = ['Bonjour ', 'le monde.'];
        runtime.parsedSlots = ['你好，', '世界。'];

        await expect(translateTextSlots(origins, translationSnapshot({
            service: 'chromeTranslator',
            sourceLanguage: 'auto',
        }))).resolves.toEqual(['译:Bonjour ', '译:le monde.']);

        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([['Bonjour '], ['le monde.']]);
        expect(runtime.requestOptions[0]).toMatchObject({
            serviceOverride: 'chromeTranslator',
            sourceLanguage: 'auto',
            sourceLanguageDetectionText: 'Bonjour \nle monde.',
        });

        runtime.requests.mockClear();
        runtime.requestOptions = [];
        runtime.requestContexts = [];
        await translateTextSlots(origins, translationSnapshot({
            service: 'chromeTranslator',
            sourceLanguage: 'fr',
        }));
        expect(runtime.requestOptions[0]).not.toHaveProperty('sourceLanguageDetectionText');

        runtime.requests.mockClear();
        runtime.requestOptions = [];
        runtime.requestContexts = [];
        await translateTextSlots(origins, translationSnapshot({
            service: 'custom-provider',
            sourceLanguage: 'auto',
        }));
        expect(runtime.requestOptions[0]).not.toHaveProperty('sourceLanguageDetectionText');
    });

    it('截图中文评论在真实语言判定下不进入批次，外语槽仍翻译且按原索引回填', async () => {
        const actualDetect = await vi.importActual<typeof import('@/src/core/language/detect')>('@/src/core/language/detect');
        runtime.clearlyTargetLanguage.mockImplementation(actualDetect.shouldSkipTranslationForTarget);
        const origins = [chinesePosts[0]!, 'English source', ...chinesePosts.slice(1), '這個軟體可以翻譯網頁。'];
        const snapshot = translationSnapshot({service: 'freeTranslation', targetLanguage: 'zh-Hans'});
        await expect(translateTextSlots(origins, snapshot)).resolves.toEqual(origins.map((text) =>
            chinesePosts.includes(text) ? text : `译:${text}`));
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.requests).toHaveBeenCalledWith(['English source', '這個軟體可以翻譯網頁。']);
        runtime.requests.mockClear();
        await expect(translateTextSlots(chinesePosts, snapshot)).resolves.toEqual(chinesePosts);
        expect(runtime.requests).not.toHaveBeenCalled();
    });

    it('文本槽在请求前保留目标语言与非文字内容，并按原索引回填译文', async () => {
        runtime.clearlyTargetLanguage.mockImplementation((value) =>
            value === '中文' || value === '≡' || value === '8');
        const snapshot = translationSnapshot({service: 'freeTranslation'});
        const session = {active: true, translationSlotCache: new Map()};

        await expect(translateTextSlots(
            ['English source', '中文', '≡', '8'],
            snapshot,
            undefined,
            undefined,
            session,
        )).resolves.toEqual(['译:English source', '中文', '≡', '8']);
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.requests).toHaveBeenCalledWith(['English source']);

        await expect(translateTextSlots(['中文', '≡', '8'], snapshot, undefined, undefined, session))
            .resolves.toEqual(['中文', '≡', '8']);
        expect(runtime.requests).toHaveBeenCalledOnce();

        runtime.requests.mockClear();
        await expect(translateTextSlots(
            [undefined as never, '中文'],
            snapshot,
            undefined,
            undefined,
            session,
        )).resolves.toEqual(['译:', '中文']);
        expect(runtime.requests).toHaveBeenCalledWith(['']);

        runtime.requests.mockResolvedValueOnce([]);
        await expect(translateTextSlots(
            ['Invalid batch', '中文'],
            snapshot,
            undefined,
            undefined,
            session,
        )).resolves.toEqual([]);

        runtime.requests.mockResolvedValueOnce([undefined as never]);
        await expect(translateTextSlots(
            ['Invalid item', '中文'],
            translationSnapshot({service: 'custom-provider'}),
        )).resolves.toEqual(['', '中文']);
    });

    it.each(['google', 'microsoft', 'deepL', 'azureTranslator', 'googleCloudTranslation'])(
        '原生 %s 数组在关闭 AI 多段时仍自动跨候选合批', async (service) => {
            runtime.nativeBatchEnabled = true;
            const session = {active: true, translationSlotCache: new Map()};
            const snapshot = translationSnapshot({service, enableAIMultiSegment: false});
            await expect(Promise.all([
                translateTextSlots(['First'], snapshot, undefined, undefined, session),
                translateTextSlots(['Second'], snapshot, undefined, undefined, session),
            ])).resolves.toEqual([['译:First'], ['译:Second']]);
            expect(runtime.requests).toHaveBeenCalledOnce();
            expect(runtime.requests).toHaveBeenCalledWith(['First', 'Second']);
            expect(runtime.requestOptions[0]).not.toHaveProperty('aiMultiSegment');
        },
    );

    it.each(['google', 'microsoft', 'deepL', 'azureTranslator', 'googleCloudTranslation'])(
        '%s 原生关闭后不跨候选合批，AI 多段开启也不能绕过', async service => {
            runtime.nativeBatchEnabled = true;
            const session = {active: true, translationSlotCache: new Map()};
            const snapshot = translationSnapshot({service, enableNativeBatch: false, enableAIMultiSegment: true});
            await expect(Promise.all([
                translateTextSlots(['First'], snapshot, undefined, undefined, session),
                translateTextSlots(['Second'], snapshot, undefined, undefined, session),
            ])).resolves.toEqual([['译:First'], ['译:Second']]);
            expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([['First'], ['Second']]);
            expect(runtime.requestOptions.every(options => options.enableNativeBatch === false && options.aiMultiSegment !== true)).toBe(true);
        },
    );

    it('打开 AI 多段时，B站正文仍交给独立适配器处理', async () => {
        const snapshot = translationSnapshot({service: 'bilibili', enableAIMultiSegment: true});
        const session = {active: true, translationSlotCache: new Map()};
        await expect(Promise.all([
            translateTextSlots(['First\n\nSecond'], snapshot, undefined, undefined, session),
            translateTextSlots(['Next'], snapshot, undefined, undefined, session),
        ])).resolves.toEqual([['译:First\n\nSecond'], ['译:Next']]);
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([['First\n\nSecond'], ['Next']]);
        expect(runtime.requestOptions.every(options => options.serviceOverride === 'bilibili' && options.aiMultiSegment !== true)).toBe(true);
    });

    it('网页原生偏好按服务捕获且不改变既有会话的冻结快照', () => {
        runtime.config.nativeBatchTranslationEnabled = {microsoft: false};
        const first = captureFullPageTranslationConfig();
        const alternate = captureFullPageTranslationConfig({service: 'google'});
        runtime.config.nativeBatchTranslationEnabled.microsoft = true;
        expect(first.enableNativeBatch).toBe(false);
        expect(alternate.enableNativeBatch).toBe(true);
        const next = captureFullPageTranslationConfig();
        expect(next.enableNativeBatch).toBe(true);
        expect(getTranslationInvocationIdentity(first)).not.toBe(getTranslationInvocationIdentity(next));
        expect(getTranslationInvocationIdentity(translationSnapshot()))
            .toBe(getTranslationInvocationIdentity(translationSnapshot({enableNativeBatch: true})));
    });
    it('同原文的已结算会话缓存按原生开关隔离，旧缺字段与 true 共用默认身份', async () => {
        runtime.nativeBatchEnabled = true;
        const session = {active: true, translationSlotCache: new Map(), requestSignal: new AbortController().signal};
        await translateTextSlots(['Same'], translationSnapshot(), undefined, undefined, session);
        await translateTextSlots(['Same'], translationSnapshot({enableNativeBatch: true}), undefined, undefined, session);
        expect(runtime.requests).toHaveBeenCalledOnce();
        await translateTextSlots(['Same'], translationSnapshot({enableNativeBatch: false}), undefined, undefined, session);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requestOptions[1]).toMatchObject({enableNativeBatch: false});
    });

    it('默认原生能力经过全文 runtime drain 合并并将译文回填各自候选', async () => {
        runtime.nativeBatchEnabled = true;
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<main><p id="first">First native paragraph.</p><p id="second">Second native paragraph.</p></main>';
        const owners = Array.from(document.querySelectorAll<HTMLElement>('p'));
        owners.forEach(owner => setLayoutBox(owner, 600, 60));
        runtime.candidates = owners.map(element => ({element, kind: 'content', reason: 'native-runtime-drain'}));
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.requests).toHaveBeenCalledWith(['First native paragraph.', 'Second native paragraph.']);
        expect(owners.map(owner => owner.querySelector('.fluent-read-bilingual-content')?.textContent))
            .toEqual(['译:First native paragraph.', '译:Second native paragraph.']);
        expect(runtime.requestOptions[0]).not.toHaveProperty('aiMultiSegment');
    });

    it('原生合批在 queueMicrotask 缺失时使用 Promise 调度且保留数组协议', async () => {
        runtime.nativeBatchEnabled = true;
        replaceGlobal('queueMicrotask', undefined);
        const session = {active: true, translationSlotCache: new Map()};
        const pending = Promise.all([
            translateTextSlots(['First native source'], translationSnapshot(), undefined, undefined, session),
            translateTextSlots(['Second native source'], translationSnapshot(), undefined, undefined, session),
        ]);
        await expect(pending).resolves.toEqual([['译:First native source'], ['译:Second native source']]);
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.requests).toHaveBeenCalledWith(['First native source', 'Second native source']);
        expect(runtime.requestOptions[0]).not.toHaveProperty('aiMultiSegment');
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
        {service: 'ai', enabled: true, model: 'ai-model', configured: 1, expected: 8},
        {service: 'ai', enabled: true, model: 'ai-model', configured: 2, expected: 8},
        {service: 'ai', enabled: true, model: 'ai-model', configured: 10, expected: 10},
        {service: 'ai', enabled: true, model: 'ai-model', configured: 100, expected: 100},
        {service: 'ai', enabled: true, model: 'ai-model', configured: 0, expected: 10},
        {service: 'ai', enabled: false, model: 'ai-model', configured: 1, expected: 1},
        {service: 'ai', enabled: true, model: 'mt-only', configured: 1, expected: 1},
        {service: 'microsoft', enabled: true, model: '', configured: 1, expected: 1},
        {service: 'composite:fixture', enabled: true, model: '', configured: 1, expected: 1},
        {service: 'localTranslation', enabled: false, model: '', configured: 1, expected: 1},
        {service: 'localTranslation', enabled: false, model: '', configured: 2, expected: 2},
        {service: 'localTranslation', enabled: false, model: '', configured: 6, expected: 2},
        {service: 'localTranslation', enabled: false, model: '', configured: 0, expected: 2},
    ])('候选准备容量仅为可用 AI 多段保留一批 %j', ({service, enabled, model, configured, expected}) => {
        expect(getFullPageTranslationCandidateConcurrency(translationSnapshot({service, model, enableAIMultiSegment: enabled}), configured))
            .toBe(expected);
    });

    it.each([2, 16, 32])('AI 自定义 %s 段预算同时决定候选准备容量与分包，仍独立于请求并发', async maxSegments => {
        const controllers: AbortController[] = [];
        const BrowserAbortController = AbortController;
        replaceGlobal('AbortController', class extends BrowserAbortController {
            constructor() {
                super();
                // 浏览器 EventTarget 没有 Node 的默认十监听器门槛；只为本用例允许最多两批32段，结束仍检查全部释放。
                setMaxListeners(64, this.signal);
                controllers.push(this);
            }
        });
        runtime.config.service = 'ai';
        runtime.config.model.ai = 'ai-model';
        runtime.config.enableAIMultiSegment = true;
        runtime.config.aiMultiSegmentMaxSegments = maxSegments;
        runtime.config.maxConcurrentTranslations = 1;
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        const snapshot = captureFullPageTranslationConfig();
        expect(getFullPageTranslationCandidateConcurrency(snapshot, 1)).toBe(maxSegments);
        expect(getFullPageTranslationCandidateConcurrency(snapshot, 100)).toBe(100);
        const sources = Array.from({length: maxSegments + 1}, (_, index) => `Custom budget paragraph ${index}.`);
        document.body.innerHTML = `<main>${sources.map(source => `<p>${source}</p>`).join('')}</main>`;
        const owners = Array.from(document.querySelectorAll<HTMLElement>('p'));
        owners.forEach(owner => setLayoutBox(owner, 600, 60));
        runtime.candidates = owners.map(element => ({element, kind: 'content', reason: 'ai-custom-budget'}));
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests.mock.calls.map(([origins]) => origins)).toEqual([sources.slice(0, maxSegments), sources.slice(maxSegments)]);
        expect(owners.map(owner => owner.querySelector('.fluent-read-bilingual-content')?.textContent))
            .toEqual(sources.map(source => `译:${source}`));
        restoreOriginalContent();
        expect(controllers.every(controller => getEventListeners(controller.signal, 'abort').length === 0)).toBe(true);
    });

    it.each([1, 2])('AI 多段在请求并发 %s 时仍准入默认八段，两个批次按来源顺序回填', async concurrency => {
        runtime.config.service = 'ai';
        runtime.config.model.ai = 'ai-model';
        runtime.config.enableAIMultiSegment = true;
        runtime.config.maxConcurrentTranslations = concurrency;
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        const sources = Array.from({length: 16}, (_, index) => `Batch paragraph number ${index}.`);
        document.body.innerHTML = `<main>${sources.map(source => `<p>${source}</p>`).join('')}</main>`;
        const owners = Array.from(document.querySelectorAll<HTMLElement>('p'));
        owners.forEach(owner => setLayoutBox(owner, 600, 60));
        runtime.candidates = owners.map(element => ({element, kind: 'content', reason: 'ai-low-concurrency'}));
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests.mock.calls.map(([origins]) => origins)).toEqual([sources.slice(0, 8), sources.slice(8)]);
        expect(owners.map(owner => owner.querySelector('.fluent-read-bilingual-content')?.textContent))
            .toEqual(sources.map(source => `译:${source}`));
        expect(runtime.requestOptions.every(options => options.aiMultiSegment === true)).toBe(true);
        restoreOriginalContent();
        expect(owners.map(owner => owner.textContent)).toEqual(sources);
    });

    it('AI 多段经过 8ms 全文 drain 切片仍合并邻段并按各自 owner 回填', async () => {
        runtime.config.service = 'ai';
        runtime.config.model.ai = 'ai-model';
        runtime.config.enableAIMultiSegment = true;
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'viewport';
        document.body.innerHTML = '<main><p>First sliced paragraph.</p><p>Second sliced paragraph.</p><p>Third sliced paragraph.</p></main>';
        const owners = Array.from(document.querySelectorAll<HTMLElement>('p'));
        owners.forEach(owner => setLayoutBox(owner, 600, 60));
        runtime.candidates = owners.map(element => ({element, kind: 'content', reason: 'ai-runtime-drain-slices'}));
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        expect(runtime.requests).not.toHaveBeenCalled();
        let sourceReadTime = 0;
        runtime.sourceReads.mockImplementation(() => { sourceReadTime += 10; });
        const now = vi.spyOn(performance, 'now').mockImplementation(() => sourceReadTime);
        try {
            const observer = TestIntersectionObserver.instances[0]!;
            owners.forEach(owner => observer.emit(owner, true));
            await finishScheduledWork();
            expect(runtime.requests).toHaveBeenCalledOnce();
            expect(runtime.requests).toHaveBeenCalledWith([
                'First sliced paragraph.', 'Second sliced paragraph.', 'Third sliced paragraph.',
            ]);
            expect(runtime.requestOptions[0]).toMatchObject({aiMultiSegment: true});
            expect(owners.map(owner => owner.querySelector('.fluent-read-bilingual-content')?.textContent))
                .toEqual(['译:First sliced paragraph.', '译:Second sliced paragraph.', '译:Third sliced paragraph.']);
        } finally {
            now.mockRestore();
            runtime.sourceReads.mockReset();
        }
    });

    it('AI 多段在视口模式跨连续帧 IntersectionObserver 回调合并相邻段落', async () => {
        runtime.config.service = 'ai';
        runtime.config.model.ai = 'ai-model';
        runtime.config.enableAIMultiSegment = true;
        runtime.config.aiMultiSegmentMaxSegments = 8;
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'viewport';
        document.body.innerHTML = '<main>'
            + '<p>First visible paragraph.</p>'
            + '<p>Second visible paragraph.</p>'
            + '<p>Third visible paragraph.</p>'
            + '<p>Fourth visible paragraph.</p>'
            + '</main>';
        const owners = Array.from(document.querySelectorAll<HTMLElement>('p'));
        owners.forEach(owner => setLayoutBox(owner, 600, 60));
        runtime.candidates = owners.map(element => ({element, kind: 'content', reason: 'ai-viewport-scroll-batches'}));
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        expect(runtime.requests).not.toHaveBeenCalled();
        const observer = TestIntersectionObserver.instances[0]!;
        for (const owner of owners) {
            // 每帧（约 16ms）进入一段，四段都应在固定收集窗口内进入同一待发批次。
            observer.emit(owner, true);
            await Promise.resolve();
            await vi.advanceTimersByTimeAsync(16);
        }
        expect(runtime.requests).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(16);
        await finishScheduledWork();
        expect(runtime.requests.mock.calls.map(([origins]) => origins)).toEqual([[
            'First visible paragraph.',
            'Second visible paragraph.',
            'Third visible paragraph.',
            'Fourth visible paragraph.',
        ]]);
        expect(runtime.requestOptions.every(options => options.aiMultiSegment === true)).toBe(true);
        expect(owners.map(owner => owner.querySelector('.fluent-read-bilingual-content')?.textContent))
            .toEqual([
                '译:First visible paragraph.',
                '译:Second visible paragraph.',
                '译:Third visible paragraph.',
                '译:Fourth visible paragraph.',
            ]);
    });

    it('AI 多段在视口模式等待约 80ms 后发送孤立可见段落', async () => {
        runtime.config.service = 'ai';
        runtime.config.model.ai = 'ai-model';
        runtime.config.enableAIMultiSegment = true;
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'viewport';
        document.body.innerHTML = '<main><p>Lone visible paragraph.</p></main>';
        const owner = document.querySelector<HTMLElement>('p')!;
        setLayoutBox(owner, 600, 60);
        runtime.candidates = [{element: owner, kind: 'content', reason: 'ai-viewport-lone-paragraph'}];
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        expect(runtime.requests).not.toHaveBeenCalled();
        TestIntersectionObserver.instances[0]!.emit(owner, true);
        await vi.advanceTimersByTimeAsync(79);
        expect(runtime.requests).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.requests).toHaveBeenCalledWith(['Lone visible paragraph.']);
        expect(owner.querySelector('.fluent-read-bilingual-content')?.textContent)
            .toBe('译:Lone visible paragraph.');
    });

    it('AI 多段合并全文 runtime 中异步准备的富文本与普通相邻正文', async () => {
        runtime.config.service = 'ai';
        runtime.config.model.ai = 'ai-model';
        runtime.config.enableAIMultiSegment = true;
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        runtime.realTextExtraction = true;
        runtime.realSourceSnapshots = true;
        document.body.innerHTML = '<main><p>First plain paragraph.</p><p>Second rich paragraph<strong>.</strong></p><p>Third plain paragraph.</p></main>';
        const owners = Array.from(document.querySelectorAll<HTMLElement>('p'));
        owners.forEach(owner => setLayoutBox(owner, 600, 60));
        runtime.candidates = owners.map(element => ({element, kind: 'content', reason: 'ai-runtime-async-rich-text'}));
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.requests).toHaveBeenCalledWith([
            'First plain paragraph.', 'Second rich paragraph.', 'Third plain paragraph.',
        ]);
        expect(runtime.requestOptions[0]).toMatchObject({aiMultiSegment: true});
        expect(owners.map(owner => owner.querySelector('.fluent-read-bilingual-content')?.textContent))
            .toEqual(['译:First plain paragraph.', '译:Second rich paragraph.', '译:Third plain paragraph.']);
    });

    it.each(['microsoft', 'ai'])('微任务单候选 %s 冻结请求上下文，页面标题在 flush 前改变不污染旧请求', async service => {
        runtime.nativeBatchEnabled = true;
        const session = {active: true, translationSlotCache: new Map()};
        const snapshot = translationSnapshot({service, enableAIMultiSegment: service === 'ai'});
        const pending = translateTextSlots(['Frozen title source'], snapshot, undefined, undefined, session);
        document.title = 'Later route title';
        await expect(collectAIRequest(pending)).resolves.toEqual(['译:Frozen title source']);
        expect(runtime.requestContexts).toEqual(['Fixture']);
    });

    it('原生合批冻结调用快照，并将语言、模型和页面上下文变化隔离', async () => {
        runtime.nativeBatchEnabled = true;
        const session = {active: true, translationSlotCache: new Map(), pageContextGeneration: 0};
        const snapshot = translationSnapshot({glossaryIds: ['one']});
        const origins = ['First frozen'];
        const first = translateTextSlots(origins, snapshot, undefined, undefined, session);
        origins[0] = 'Changed source';
        snapshot.targetLanguage = 'ja';
        (snapshot.glossaryIds as string[]).push('two');
        const second = translateTextSlots(['Second'], translationSnapshot({glossaryIds: ['one']}), undefined, undefined, session);
        const third = translateTextSlots(['Japanese'], snapshot, undefined, undefined, session);
        session.pageContextGeneration += 1;
        const fourth = translateTextSlots(['New context'], translationSnapshot({glossaryIds: ['one']}), undefined, undefined, session);
        await expect(Promise.all([first, second, third, fourth])).resolves.toEqual([
            ['译:First frozen'], ['译:Second'], ['译:Japanese'], ['译:New context'],
        ]);
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([
            ['First frozen', 'Second'], ['Japanese'], ['New context'],
        ]);
        expect(runtime.requestOptions[0]).toMatchObject({targetLanguage: 'zh', glossaryIds: ['one']});
    });

    it.each([
        {name: '缺中间项', invalid: ['译:A', '译:C']},
        {name: '额外项', invalid: ['译:A', '译:B', '译:C', '额外']},
        {name: '空译文', invalid: ['译:A', '', '译:C']},
        {name: '非字符串', invalid: ['译:A', 42, '译:C']},
        {name: '稀疏数组', invalid: Object.assign(new Array(3), {0: '译:A', 2: '译:C'})},
        {name: '不可见空译文', invalid: ['译:A', '\u200b', '译:C']},
    ])('原生最终结构异常 $name 整批拒绝且不发布局部结果或再次获得恢复预算', async ({invalid}) => {
        runtime.nativeBatchEnabled = true;
        const session = {active: true, translationSlotCache: new Map()};
        runtime.requests.mockResolvedValueOnce(invalid as string[]);
        let committed = 0;
        const results = await Promise.allSettled([
            translateTextSlots(['A'], translationSnapshot(), undefined, undefined, session)
                .then(value => { committed += 1; return value; }),
            translateTextSlots(['B', 'C'], translationSnapshot(), undefined, undefined, session)
                .then(value => { committed += 1; return value; }),
        ]);
        expect(results.every(result => result.status === 'rejected'
            && result.reason.code === 'NATIVE_BATCH_RESPONSE_INVALID')).toBe(true);
        expect(committed).toBe(0);
        expect(runtime.requests).toHaveBeenCalledOnce();
    });

    it.each(['NATIVE_BATCH_RESPONSE_INVALID', 'TRANSLATION_SLOT_RESPONSE_INVALID'])(
        '原生 broker 最终恢复失败 code=%s 时全文 runtime 保留原文并呈现失败状态', async code => {
        // 固定本例的单批前提；跨时间片调度不应取决于 coverage 插桩耗时。
        replaceGlobal('performance', {now: () => Date.now()});
        runtime.nativeBatchEnabled = true;
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<main><p>A native paragraph remains original.</p><p>Another paragraph remains original.</p></main>';
        const owners = Array.from(document.querySelectorAll<HTMLElement>('p'));
        owners.forEach(owner => setLayoutBox(owner, 600, 60));
        runtime.candidates = owners.map(element => ({element, kind: 'content', reason: 'native-final-failure'}));
        runtime.requests.mockRejectedValueOnce({kind: 'response', code, message: 'bad scalar recovery'});
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(owners.map(owner => owner.textContent))
            .toEqual(['A native paragraph remains original.', 'Another paragraph remains original.']);
        expect(owners.map(owner => getTranslationState(owner)?.phase)).toEqual(['error', 'error']);
        expect(document.querySelector('.fluent-read-bilingual-content')).toBeNull();
    });

    it('原生共享批次取消一个候选后保持其他候选的原始响应索引', async () => {
        runtime.nativeBatchEnabled = true;
        const session = {active: true, translationSlotCache: new Map()};
        const response = deferred<string[]>();
        runtime.requests.mockReturnValue(response.promise);
        const cancelled = new AbortController();
        const a = translateTextSlots(['A'], translationSnapshot(), cancelled.signal, undefined, session);
        const b = translateTextSlots(['B'], translationSnapshot(), undefined, undefined, session);
        await Promise.resolve();
        await Promise.resolve();
        const sharedSignal = runtime.requestOptions[0]?.signal as AbortSignal;
        cancelled.abort();
        await expect(a).rejects.toMatchObject({name: 'AbortError'});
        expect(sharedSignal.aborted).toBe(false);
        response.resolve(['译:A', '译:B']);
        await expect(b).resolves.toEqual(['译:B']);
        expect(runtime.cancelQueue).not.toHaveBeenCalled();
    });

    it('全文结束取消原生共享批次并清理所有请求取消域', async () => {
        runtime.nativeBatchEnabled = true;
        const session = {active: true, translationSlotCache: new Map(), ...createFullPageRequestSessionState()};
        const response = deferred<string[]>();
        runtime.requests.mockReturnValue(response.promise);
        const a = translateTextSlots(['A'], translationSnapshot(), undefined, undefined, session);
        const b = translateTextSlots(['B'], translationSnapshot(), undefined, undefined, session);
        await Promise.resolve();
        await Promise.resolve();
        const sharedSignal = runtime.requestOptions[0]?.signal as AbortSignal;
        disposeFullPageRequestSession(session, new Error('ended'));
        await expect(a).rejects.toMatchObject({name: 'AbortError'});
        await expect(b).rejects.toMatchObject({name: 'AbortError'});
        expect(sharedSignal.aborted).toBe(true);
        expect(session.requestControllers.size).toBe(0);
        expect(session.requestQueueSessions.size).toBe(0);
        response.resolve(['late A', 'late B']);
        await Promise.resolve();
    });

    it('节点取消绑定只响应当前会话，结算释放后不再持有节点，路由更新保留 active 并启用新取消域', () => {
        const detached = new AbortController();
        const releaseDetached = bindFullPageRequestSessionAttempt({active: true, translationSlotCache: new Map()}, detached);
        releaseDetached();
        expect(detached.signal.aborted).toBe(false);

        const session = {active: true, translationSlotCache: new Map(), ...createFullPageRequestSessionState()};
        const settled = new AbortController();
        const releaseSettled = bindFullPageRequestSessionAttempt(session, settled);
        releaseSettled();
        const pending = new AbortController();
        const releasePending = bindFullPageRequestSessionAttempt(session, pending);
        const previousSignal = session.requestSignal;
        invalidateFullPageRequestSessionForRoute(session);
        expect(settled.signal.aborted).toBe(false);
        expect(pending.signal.aborted).toBe(true);
        expect(previousSignal.aborted).toBe(true);
        expect(session).toMatchObject({active: true, pageContextGeneration: 1, renderCommitGeneration: 1});
        expect(session.requestSignal).not.toBe(previousSignal);
        expect(session.requestSignal.aborted).toBe(false);
        releasePending();

        const next = new AbortController();
        const releaseNext = bindFullPageRequestSessionAttempt(session, next);
        session.requestController.abort();
        expect(next.signal.aborted).toBe(true);
        releaseNext();
        const afterCancellation = new AbortController();
        const releaseAborted = bindFullPageRequestSessionAttempt(session, afterCancellation);
        expect(afterCancellation.signal.aborted).toBe(true);
        releaseAborted();
    });

    it('原生单候选最终结构异常直接失败，普通网络错误不在前端拆分放大', async () => {
        runtime.nativeBatchEnabled = true;
        runtime.requests.mockResolvedValueOnce(['误配']);
        await expect(translateTextSlots(['A', 'B'], translationSnapshot()))
            .rejects.toMatchObject({kind: 'response', code: 'NATIVE_BATCH_RESPONSE_INVALID'});
        expect(runtime.requests).toHaveBeenCalledOnce();
        runtime.requests.mockReset().mockRejectedValue(new Error('network unavailable'));
        const session = {active: true, translationSlotCache: new Map()};
        await expect(Promise.all([
            translateTextSlots(['First'], translationSnapshot(), undefined, undefined, session),
            translateTextSlots(['Second'], translationSnapshot(), undefined, undefined, session),
        ])).rejects.toThrow('network unavailable');
        expect(runtime.requests).toHaveBeenCalledOnce();
    });

    it('无原生批协议的机器服务逐槽发送原文且不依赖 BEGIN/END 标记', async () => {
        await expect(translateTextSlots(['Label A', 'Label B'], translationSnapshot({service: 'youdao'})))
            .resolves.toEqual(['译:Label A', '译:Label B']);
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([['Label A'], ['Label B']]);
        expect(runtime.requestOptions.every(options => !options.validateTranslationSlots)).toBe(true);
    });

    it.each([
        {enableAIContext: true, compositeAIContext: true, requests: 2},
        {enableAIContext: false, compositeAIContext: true, requests: 1},
        {enableAIContext: true, compositeAIContext: false, requests: 1},
    ])('组合上下文能力 %j 只在真实消费页面上下文时失效已完成槽缓存', async ({enableAIContext, compositeAIContext, requests}) => {
        const snapshot = translationSnapshot({service: 'composite:context', enableAIContext, compositeAIContext});
        const session = {active: true, translationSlotCache: new Map(), translationConfig: snapshot,
            ...createFullPageRequestSessionState()};
        await expect(translateTextSlots(['Context-sensitive paragraph'], snapshot, undefined, undefined, session)).resolves.toEqual(['译:Context-sensitive paragraph']);
        await expect(translateTextSlots(['Context-sensitive paragraph'], snapshot, undefined, undefined, session)).resolves.toEqual(['译:Context-sensitive paragraph']);
        expect(runtime.requests).toHaveBeenCalledOnce();
        invalidateContextSensitiveRequestCache(session);
        expect(session.pageContextGeneration).toBe(requests - 1);
        await expect(translateTextSlots(['Context-sensitive paragraph'], snapshot, undefined, undefined, session)).resolves.toEqual(['译:Context-sensitive paragraph']);
        expect(runtime.requests).toHaveBeenCalledTimes(requests);
    });

    it('不接受通用提示词的翻译专用 AI 模型逐槽发送原文', async () => {
        const snapshot = translationSnapshot({service: 'ai', model: 'mt-only', enableAIMultiSegment: true});
        const session = {active: true, translationSlotCache: new Map()};
        await expect(translateTextSlots(['A', 'B'], snapshot, undefined, undefined, session))
            .resolves.toEqual(['译:A', '译:B']);
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([['A'], ['B']]);
        expect(runtime.requestOptions.every(options => !options.validateTranslationSlots && !options.aiMultiSegment)).toBe(true);
    });

    it.each(['AI_MULTI_SEGMENT_RESPONSE_INVALID', 'TRANSLATION_SLOT_RESPONSE_INVALID'])(
        'AI 协议失败 %s 在正文 mutation 后仍熔断同会话同快照，其他模型仍可合批', async code => {
        const snapshot = translationSnapshot({service: 'ai', model: 'first-model', enableAIMultiSegment: true});
        const session = {active: true, translationSlotCache: new Map(), translationConfig: snapshot,
            ...createFullPageRequestSessionState()};
        runtime.requests.mockRejectedValueOnce({kind: 'response', code});
        await collectAIRequest(Promise.all([
            translateTextSlots(['A'], snapshot, undefined, undefined, session),
            translateTextSlots(['B'], snapshot, undefined, undefined, session),
        ]));
        invalidateContextSensitiveRequestCache(session);
        expect(session.pageContextGeneration).toBe(1);
        runtime.requests.mockClear();
        runtime.requestOptions = [];
        runtime.requestContexts = [];
        await collectAIRequest(Promise.all([
            translateTextSlots(['C', 'D'], snapshot, undefined, undefined, session),
            translateTextSlots(['E'], snapshot, undefined, undefined, session),
        ]));
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([['C'], ['D'], ['E']]);
        expect(runtime.requestOptions.every(options => !options.aiMultiSegment)).toBe(true);
        invalidateContextSensitiveRequestCache(session);
        expect(session.pageContextGeneration).toBe(2);
        runtime.requests.mockClear();
        runtime.requestOptions = [];
        await collectAIRequest(Promise.all([
            translateTextSlots(['H', 'I'], snapshot, undefined, undefined, session),
            translateTextSlots(['J'], snapshot, undefined, undefined, session),
        ]));
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([['H'], ['I'], ['J']]);
        expect(runtime.requestOptions.every(options => !options.aiMultiSegment)).toBe(true);
        runtime.requests.mockClear();
        const other = {...snapshot, model: 'second-model'};
        await collectAIRequest(Promise.all([
            translateTextSlots(['F'], other, undefined, undefined, session),
            translateTextSlots(['G'], other, undefined, undefined, session),
        ]));
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.requestOptions.at(-1)).toMatchObject({aiMultiSegment: true});
    });

    it('AI 同源不同 owner 的在途工作隔离，邻段变化后不复用旧批次的已结算译文', async () => {
        document.body.innerHTML = '<section><p>Same</p><p>First neighbor</p></section><section><p>Same</p><p>Second neighbor</p></section>';
        const owners = Array.from(document.querySelectorAll('p'));
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true, enableAIContext: false});
        const session = {active: true, translationSlotCache: new Map(), translationConfig: snapshot,
            ...createFullPageRequestSessionState()};
        runtime.requests.mockImplementation(async texts => texts.map(text => text === 'Same'
            ? `根据:${texts[1]}` : `译:${text}`));
        const first = Promise.all(owners.map(owner => translateTextSlots(
            [owner.textContent ?? ''], snapshot, undefined, undefined, session, false, owner)));
        await expect(collectAIRequest(first)).resolves.toEqual([
            ['根据:First neighbor'], ['译:First neighbor'], ['根据:Second neighbor'], ['译:Second neighbor'],
        ]);
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([
            ['Same', 'First neighbor'], ['Same', 'Second neighbor'],
        ]);
        expect(session.translationRequestCache.size).toBe(0);
        owners[1]!.textContent = 'Changed neighbor';
        await expect(collectAIRequest(Promise.all([owners[0]!, owners[1]!].map(owner => translateTextSlots(
            [owner.textContent ?? ''], snapshot, undefined, undefined, session, false, owner)))))
            .resolves.toEqual([['根据:Changed neighbor'], ['译:Changed neighbor']]);
        expect(runtime.requests).toHaveBeenCalledTimes(3);
    });

    it('关闭 AI 页面上下文但开启多段时，邻段 mutation 失效入口隔离新 generation 的在途请求', async () => {
        document.body.innerHTML = '<main><p>Same paragraph</p><p>Changed neighbor</p></main>';
        const owner = document.querySelector('p')!;
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true, enableAIContext: false});
        const session = {active: true, translationSlotCache: new Map(), translationConfig: snapshot,
            ...createFullPageRequestSessionState()};
        const oldResponse = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(oldResponse.promise);
        const old = translateTextSlots(['Same paragraph'], snapshot, undefined, undefined, session, false, owner);
        await vi.advanceTimersByTimeAsync(40);
        expect(session.translationRequestCache.size).toBe(1);
        // runtime 的来源/相邻内容 mutation 已调用此统一失效入口。
        invalidateContextSensitiveRequestCache(session);
        expect(session.pageContextGeneration).toBe(1);
        expect(session.translationRequestCache.size).toBe(0);
        await expect(collectAIRequest(translateTextSlots(['Same paragraph'], snapshot, undefined, undefined, session, false, owner)))
            .resolves.toEqual(['译:Same paragraph']);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        oldResponse.resolve(['旧邻段译文']);
        await expect(collectAIRequest(old)).resolves.toEqual(['旧邻段译文']);
        expect(session.translationRequestCache.size).toBe(0);
    });

    it('AI 从真实 DOM 只合并同父直接相邻正文，不跨未提交的中间段或章节', async () => {
        document.body.innerHTML = '<main><p>A</p><p>B</p><p>C</p><section><p>D</p></section></main>';
        const owners = Array.from(document.querySelectorAll('p'));
        const session = {active: true, translationSlotCache: new Map()};
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true});
        await collectAIRequest(Promise.all(owners.map((owner, index) => translateTextSlots(
            [String(index)], snapshot, undefined, undefined, session, false, owner))));
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([['0', '1', '2'], ['3']]);
        runtime.requests.mockClear();
        await collectAIRequest(Promise.all([owners[0]!, owners[2]!].map((owner, index) => translateTextSlots(
            [`Gap ${index}`], snapshot, undefined, undefined, session, false, owner))));
        expect(runtime.requests).toHaveBeenCalledTimes(2);
    });

    it('AI 多段跨任务乱序准备按 DOM 顺序合并，保留未提交中间段和章节边界', async () => {
        document.body.innerHTML = '<main><p>A</p><p>B</p><p>C</p><p>Unsubmitted gap</p><p>E</p><section><p>F</p></section></main>';
        const owners = Array.from(document.querySelectorAll('p'));
        const session = {active: true, translationSlotCache: new Map()};
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true});
        // 来源读取、个人修正或 provider 前置检查可让相邻候选按 A、C、B 的顺序就绪。
        const arrivalOrder = [owners[0]!, owners[2]!, owners[4]!, owners[5]!, owners[1]!];
        const pending = Promise.all(arrivalOrder.map((owner, delay) => new Promise<string[]>((resolve, reject) => {
            setTimeout(() => {
                translateTextSlots([owner.textContent ?? ''], snapshot, undefined, undefined, session, false, owner)
                    .then(resolve, reject);
            }, delay);
        })));
        await finishScheduledWork();
        await expect(collectAIRequest(pending)).resolves.toEqual([['译:A'], ['译:C'], ['译:E'], ['译:F'], ['译:B']]);
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([['A', 'B', 'C'], ['E'], ['F']]);
        expect(runtime.requestOptions.map(options => options.aiMultiSegment === true)).toEqual([true, false, false]);
    });

    it('AI 短标题可跨同列表的卡片包装层，首批两条，按原任务回填且不跨栏目', async () => {
        const card = (title: string) => `<article><div><h2>${title}</h2></div></article>`;
        document.body.innerHTML = `<header><h1>Featured</h1></header><main>${['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven'].map(card).join('')}
            <h3>Other section</h3>${card('Eight')}</main><aside>${card('Nine')}</aside>`;
        const session = {active: true, translationSlotCache: new Map()};
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true, enableAIContext: false});
        const headings = Array.from(document.querySelectorAll('h2'));
        const owners = [document.querySelector('h1')!, ...headings.slice(0, 7).reverse(), ...headings.slice(7)];
        const pending = Promise.all(owners.map(owner => translateTextSlots([owner.textContent!],
            snapshot, undefined, undefined, session, false, owner)));
        await expect(collectAIRequest(pending)).resolves.toEqual(owners.map(owner => [`译:${owner.textContent}`]));
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([
            ['Featured'], ['One', 'Two'], ['Three', 'Four', 'Five', 'Six'], ['Seven'], ['Eight'], ['Nine'],
        ]);
    });

    it('AI 短标题在显式大预算 (>8) 下直接按用户上限合批，不被压到 2/4 条', async () => {
        const card = (title: string) => `<article><div><h2>${title}</h2></div></article>`;
        document.body.innerHTML = `<main>${['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven'].map(card).join('')}</main>`;
        const session = {active: true, translationSlotCache: new Map()};
        const snapshot = translationSnapshot({
            service: 'ai',
            enableAIMultiSegment: true,
            enableAIContext: false,
            aiMultiSegmentMaxSegments: 12,
        });
        const owners = Array.from(document.querySelectorAll('h2'));
        const pending = Promise.all(owners.map(owner => translateTextSlots([owner.textContent!],
            snapshot, undefined, undefined, session, false, owner)));
        await expect(collectAIRequest(pending)).resolves.toEqual(owners.map(owner => [`译:${owner.textContent}`]));
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([
            ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven'],
        ]);
    });

    it('表格不同列、表头和正文内的独立链接不作为一组新闻标题', async () => {
        document.body.innerHTML = `<table><tbody>
            <tr><th><a href="/">Section</a></th></tr>
            <tr><td><a href="/">Author</a></td></tr>
            <tr><td></td><td><a href="/">Headline</a></td></tr>
            </tbody></table><article><a href="/">Author profile</a></article><h2>Next story</h2>`;
        // linkedom 没有实现 HTMLTableCellElement.cellIndex。
        for (const td of document.querySelectorAll('td')) Object.defineProperty(td, 'cellIndex', {value: td.previousElementSibling ? 1 : 0});
        const owners = Array.from(document.querySelectorAll('a,h2'));
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true, enableAIContext: false});
        const session = {active: true, translationSlotCache: new Map()};
        await collectAIRequest(Promise.all(owners.map(owner => translateTextSlots([owner.textContent!],
            snapshot, undefined, undefined, session, false, owner))));
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual(owners.map(owner => [owner.textContent]));
    });

    it('AI 多段允许同列新闻链接跨元数据行，不混入其他表格、长文或显式语境', async () => {
        const row = (title: string) => `<tr><td><span><a href="/story">${title}</a></span></td></tr><tr><td>By editor</td></tr>`;
        const long = 'Long description '.repeat(12);
        document.body.innerHTML = `<table><tbody>${['First', 'Second', 'Third', 'Fourth', long].map(row).join('')}</tbody>
            <tbody>${row('Other')}</tbody></table>`;
        const owners = Array.from(document.querySelectorAll('a'));
        for (const enableAIContext of [false, true]) {
            runtime.requests.mockClear();
            const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true, enableAIContext});
            const session = {active: true, translationSlotCache: new Map()};
            await collectAIRequest(Promise.all(owners.map(owner => translateTextSlots([owner.textContent!],
                snapshot, undefined, undefined, session, false, owner))));
            expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual(enableAIContext
                ? owners.map(owner => [owner.textContent])
                : [['First', 'Second'], ['Third', 'Fourth'], [long], ['Other']]);
        }
    });

    it('AI 多段按 DOM 顺序合并 ShadowRoot 的直属相邻正文', async () => {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const shadow = host.attachShadow({mode: 'open'});
        shadow.innerHTML = '<p>Shadow first</p><p>Shadow second</p>';
        const owners = Array.from(shadow.querySelectorAll('p'));
        const session = {active: true, translationSlotCache: new Map()};
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true});
        const pending = Promise.all([owners[1]!, owners[0]!].map(owner => translateTextSlots(
            [owner.textContent ?? ''], snapshot, undefined, undefined, session, false, owner)));
        await expect(collectAIRequest(pending)).resolves.toEqual([['译:Shadow second'], ['译:Shadow first']]);
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.requests).toHaveBeenCalledWith(['Shadow first', 'Shadow second']);
        expect(runtime.requestOptions[0]).toMatchObject({aiMultiSegment: true});
    });

    it('AI 多段收集窗口从首个候选起固定有界，后到邻段不延迟发送', async () => {
        const session = {active: true, translationSlotCache: new Map(), translationMode: 'all' as const};
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true, aiMultiSegmentMaxSegments: 32});
        const first = translateTextSlots(['First'], snapshot, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(31);
        expect(runtime.requests).not.toHaveBeenCalled();
        const second = translateTextSlots(['Second'], snapshot, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(1);
        await expect(Promise.all([first, second])).resolves.toEqual([['译:First'], ['译:Second']]);
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.requests).toHaveBeenCalledWith(['First', 'Second']);
    });

    it('AI 多段视口模式默认预算 (<=8) 保持固定 80ms 收集窗口，不顺延', async () => {
        vi.setSystemTime(0);
        const session = {active: true, translationSlotCache: new Map(), translationMode: 'viewport' as const};
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true, aiMultiSegmentMaxSegments: 8});
        const first = translateTextSlots(['First'], snapshot, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(50);
        const second = translateTextSlots(['Second'], snapshot, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(29);
        expect(runtime.requests).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await expect(Promise.all([first, second])).resolves.toEqual([['译:First'], ['译:Second']]);
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.requests).toHaveBeenCalledWith(['First', 'Second']);
    });

    it('AI 多段视口模式显式大预算 (>8) 允许有界顺延至 160ms，满批立即停止顺延且取消清理计时器', async () => {
        vi.setSystemTime(0);
        const session = {active: true, translationSlotCache: new Map(), translationMode: 'viewport' as const};
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true, aiMultiSegmentMaxSegments: 12});

        // 1. 慢速到达的段落逐次顺延（0 -> 80, +50 -> 130, +110 -> 160），并在 160ms 封顶不继续延后。
        const p1 = translateTextSlots(['First'], snapshot, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(50);
        const p2 = translateTextSlots(['Second'], snapshot, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(30); // t = 80
        expect(runtime.requests).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(30); // t = 110
        const p3 = translateTextSlots(['Third'], snapshot, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(30); // t = 140
        expect(runtime.requests).not.toHaveBeenCalled();
        const p4 = translateTextSlots(['Fourth'], snapshot, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(19); // t = 159
        expect(runtime.requests).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1); // t = 160
        await expect(Promise.all([p1, p2, p3, p4])).resolves.toEqual([
            ['译:First'], ['译:Second'], ['译:Third'], ['译:Fourth'],
        ]);
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.requests).toHaveBeenCalledWith(['First', 'Second', 'Third', 'Fourth']);

        // 2. 达到段数上限时不继续顺延，按当前 80ms 窗口准时发出。
        runtime.requests.mockClear();
        const fullSession = {active: true, translationSlotCache: new Map(), translationMode: 'viewport' as const};
        const batch11 = Array.from({length: 11}, (_, i) =>
            translateTextSlots([`S${i}`], snapshot, undefined, undefined, fullSession));
        await vi.advanceTimersByTimeAsync(50);
        const last = translateTextSlots(['S11'], snapshot, undefined, undefined, fullSession);
        await vi.advanceTimersByTimeAsync(30); // t = 80 since start of this batch
        await expect(Promise.all([...batch11, last])).resolves.toHaveLength(12);
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.requests.mock.calls[0]![0]).toHaveLength(12);

        // 3. 含已中止任务与不同 batchKey 任务时仍正确过滤并顺延；全部取消后清理计时器且重置窗口状态。
        runtime.requests.mockClear();
        const mixedSession = {active: true, translationSlotCache: new Map(), translationMode: 'viewport' as const};
        const abortA = new AbortController();
        const abortB = new AbortController();
        const abortC = new AbortController();
        const otherSnap = translationSnapshot({
            service: 'ai',
            model: 'other-model',
            enableAIMultiSegment: true,
            aiMultiSegmentMaxSegments: 12,
        });
        const dropped = translateTextSlots(['Drop'], snapshot, abortA.signal, undefined, mixedSession).catch(err => err);
        const other = translateTextSlots(['Other'], otherSnap, abortB.signal, undefined, mixedSession).catch(err => err);
        abortA.abort();
        expect(await dropped).toMatchObject({name: 'AbortError'});
        await vi.advanceTimersByTimeAsync(40);
        const kept = translateTextSlots(['Kept'], snapshot, abortC.signal, undefined, mixedSession).catch(err => err);
        abortB.abort();
        expect(await other).toMatchObject({name: 'AbortError'});
        expect(vi.getTimerCount()).toBe(1);
        abortC.abort();
        expect(await kept).toMatchObject({name: 'AbortError'});
        expect(vi.getTimerCount()).toBe(0);
    });

    it('AI 多段视口模式大预算在限流背压保持期间到达的新段落不会覆盖背压计时器', async () => {
        vi.setSystemTime(0);
        const session = {active: true, translationSlotCache: new Map(), translationMode: 'viewport' as const};
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true, aiMultiSegmentMaxSegments: 12});
        runtime.requests.mockRejectedValueOnce(Object.assign(new Error('rate limited'), {
            kind: 'rate-limit', statusCode: 429, retryAfterMs: 600,
        }));
        const first = translateTextSlots(['P0'], snapshot, undefined, undefined, session).catch(err => err);
        await vi.advanceTimersByTimeAsync(80);
        expect(await first).toMatchObject({kind: 'rate-limit'});

        const p1 = translateTextSlots(['P1'], snapshot, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(80);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        const p2 = translateTextSlots(['P2'], snapshot, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(200);
        // 仍处于背压保持窗口内，不应因 p2 到达把计时器缩短回 80ms/160ms。
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(500);
        await expect(Promise.all([p1, p2])).resolves.toEqual([['译:P1'], ['译:P2']]);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requests.mock.calls[1]![0]).toEqual(['P1', 'P2']);
    });

    it('AI 多段取消中间候选后仍保留 DOM 空隙，剩余候选正常发送', async () => {
        document.body.innerHTML = '<main><p>A</p><p>B</p><p>C</p></main>';
        const owners = Array.from(document.querySelectorAll('p'));
        const session = {active: true, translationSlotCache: new Map()};
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true});
        const middle = new AbortController();
        const pending = owners.map((owner, index) => translateTextSlots(
            [owner.textContent ?? ''], snapshot, index === 1 ? middle.signal : undefined,
            undefined, session, false, owner));
        const cancelled = expect(pending[1]).rejects.toMatchObject({name: 'AbortError'});
        middle.abort();
        await cancelled;
        await expect(collectAIRequest(Promise.all([pending[0], pending[2]])))
            .resolves.toEqual([['译:A'], ['译:C']]);
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([['A'], ['C']]);
    });

    it('AI 多段独立处理脱离 DOM 的 owner，同 owner 的不同来源请求保持提交顺序', async () => {
        const owner = document.createElement('p');
        owner.textContent = 'Detached source before and after an update.';
        const session = {active: true, translationSlotCache: new Map()};
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true});
        const pending = Promise.all([
            translateTextSlots(['Before update'], snapshot, undefined, undefined, session, false, owner),
            translateTextSlots(['After update'], snapshot, undefined, undefined, session, false, owner),
        ]);
        await expect(collectAIRequest(pending)).resolves.toEqual([['译:Before update'], ['译:After update']]);
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([['Before update'], ['After update']]);
    });

    it('AI 多段候选被补充语言证据全部判定保留原文时不进入收集队列', async () => {
        const source = 'Astronomical instruments capture electromagnetic radiation across distant interstellar regions enabling detailed spectroscopic measurements alongside sophisticated computational simulations.';
        runtime.skipWithEvidence.mockResolvedValue(true);
        const session = {active: true, translationSlotCache: new Map()};
        const snapshot = translationSnapshot({service: 'ai', targetLanguage: 'en', enableAIMultiSegment: true});
        await expect(translateTextSlots([source], snapshot, undefined, undefined, session)).resolves.toEqual([source]);
        expect(runtime.skipWithEvidence).toHaveBeenCalledWith(source, 'en', undefined, undefined);
        expect(runtime.requests).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('AI 多段开关只在活跃全文会话中合并相邻候选，并遵守字符上限', async () => {
        const session = {active: true, translationSlotCache: new Map()};
        const enabled = translationSnapshot({
            service: 'ai',
            model: 'ai-model',
            enableAIMultiSegment: true,
        });

        const first = translateTextSlots(['First paragraph'], enabled, undefined, undefined, session);
        const second = translateTextSlots(['Second paragraph'], enabled, undefined, undefined, session);
        await expect(collectAIRequest(Promise.all([first, second]))).resolves.toEqual([
            ['译:First paragraph'],
            ['译:Second paragraph'],
        ]);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(runtime.requests).toHaveBeenLastCalledWith(['First paragraph', 'Second paragraph']);
        expect(runtime.requestOptions.at(-1)).toMatchObject({aiMultiSegment: true});

        runtime.requests.mockClear();
        const disabled = translationSnapshot({service: 'ai', model: 'ai-model'});
        await expect(collectAIRequest(Promise.all([
            translateTextSlots(['First paragraph'], disabled, undefined, undefined, session),
            translateTextSlots(['Second paragraph'], disabled, undefined, undefined, session),
        ]))).resolves.toEqual([['译:First paragraph'], ['译:Second paragraph']]);
        expect(runtime.requests).toHaveBeenCalledTimes(2);

        runtime.requests.mockClear();
        const longFirst = 'A'.repeat(1_500);
        const longSecond = 'B'.repeat(600);
        await collectAIRequest(Promise.all([
            translateTextSlots([longFirst], enabled, undefined, undefined, session),
            translateTextSlots([longSecond], enabled, undefined, undefined, session),
        ]));
        expect(runtime.requests).toHaveBeenCalledTimes(2);
    });

    it.each([
        {maxCharacters: 500, sourceLength: 200},
        {maxCharacters: 2_000, sourceLength: 800},
        {maxCharacters: 12_000, sourceLength: 5_000},
    ])('AI 按自定义原文字符预算分包 $maxCharacters，长段不会填满段数才发送', async ({maxCharacters, sourceLength}) => {
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true,
            aiMultiSegmentMaxSegments: 32, aiMultiSegmentMaxCharacters: maxCharacters});
        const sources = Array.from({length: 5}, (_, index) => String.fromCharCode(65 + index).repeat(sourceLength));
        const session = {active: true, translationSlotCache: new Map()};
        await expect(collectAIRequest(Promise.all(sources.map(source => translateTextSlots(
            [source], snapshot, undefined, undefined, session)))))
            .resolves.toEqual(sources.map(source => [`译:${source}`]));
        expect(runtime.requests.mock.calls.map(([origins]) => origins)).toEqual([
            sources.slice(0, 2), sources.slice(2, 4), sources.slice(4),
        ]);
    });

    it('超过 AI 原文预算的单个候选完整独立发送，后续短段仍可合批', async () => {
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true,
            aiMultiSegmentMaxSegments: 32, aiMultiSegmentMaxCharacters: 500});
        const session = {active: true, translationSlotCache: new Map()};
        const sources = ['A'.repeat(600), 'B'.repeat(200), 'C'.repeat(200)];
        await collectAIRequest(Promise.all(sources.map(source => translateTextSlots(
            [source], snapshot, undefined, undefined, session))));
        expect(runtime.requests.mock.calls.map(([origins]) => origins)).toEqual([sources.slice(0, 1), sources.slice(1)]);
    });

    it('超过 AI 两槽预算的单个富文本候选完整独立发送，后续短段按 owner 合批回填', async () => {
        document.body.innerHTML = '<main><p id="rich">Read <strong>the guide</strong> carefully.</p><p id="second">Second paragraph.</p><p id="third">Third paragraph.</p></main>';
        const owners = Array.from(document.querySelectorAll('p'));
        const sources = [['Read ', 'the guide', ' carefully.'], ['Second paragraph.'], ['Third paragraph.']];
        const richTranslations = ['阅读', '指南', '并仔细理解。'];
        runtime.parsedSlots = richTranslations;
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true,
            aiMultiSegmentMaxSegments: 2, aiMultiSegmentMaxCharacters: 2_000});
        const session = {active: true, translationSlotCache: new Map()};
        const results = await collectAIRequest(Promise.all([2, 0, 1].map(async index => {
            const owner = owners[index]!;
            const translations = await translateTextSlots(sources[index]!, snapshot,
                undefined, undefined, session, false, owner);
            return [owner.id, translations] as const;
        })));
        expect(Object.fromEntries(results)).toEqual({
            rich: richTranslations,
            second: ['译:Second paragraph.'],
            third: ['译:Third paragraph.'],
        });
        expect(runtime.requests.mock.calls.map(([origins]) => origins)).toEqual([
            [serializeTranslationSlots(sources[0]!).payload],
            ['Second paragraph.', 'Third paragraph.'],
        ]);
        expect(runtime.requestOptions[0]).toMatchObject({validateTranslationSlots: true});
        expect(runtime.requestOptions[1]).toMatchObject({aiMultiSegment: true});
    });

    it.each([
        {field: 'aiMultiSegmentMaxSegments' as const, initial: 2, changed: 32, sourceLength: 20},
        {field: 'aiMultiSegmentMaxCharacters' as const, initial: 500, changed: 12_000, sourceLength: 200},
    ])('AI 收集等待冻结 $field 并隔离不同预算的在途 owner 请求', async ({field, initial, changed, sourceLength}) => {
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true, [field]: initial});
        const original = {...snapshot};
        const session = {active: true, translationSlotCache: new Map(),
            ...createFullPageRequestSessionState()};
        const sources = ['A', 'B', 'C'].map(source => source.repeat(sourceLength));
        const pending = Promise.all(sources.map(source => translateTextSlots([source], snapshot, undefined, undefined, session)));
        snapshot[field] = changed;
        await collectAIRequest(pending);
        expect(runtime.requests.mock.calls.map(([origins]) => origins)).toEqual([sources.slice(0, 2), sources.slice(2)]);
        expect(getTranslationInvocationIdentity(original)).not.toBe(getTranslationInvocationIdentity(snapshot));

        runtime.requests.mockClear();
        const owner = document.createElement('p');
        const sameOrigin = 'Same paragraph with different batch budgets';
        await collectAIRequest(Promise.all([
            translateTextSlots([sameOrigin], original, undefined, undefined, session, false, owner),
            translateTextSlots([sameOrigin], snapshot, undefined, undefined, session, false, owner),
        ]));
        expect(runtime.requests).toHaveBeenCalledTimes(2);
    });

    it.each([
        {field: 'aiMultiSegmentMaxSegments' as const, first: 2, second: 32},
        {field: 'aiMultiSegmentMaxCharacters' as const, first: 500, second: 12_000},
    ])('AI 相同服务的 $field 预算不同也不能混入同一批', async ({field, first, second}) => {
        const session = {active: true, translationSlotCache: new Map()};
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true});
        await collectAIRequest(Promise.all(['A', 'B', 'C', 'D'].map((source, index) => translateTextSlots(
            [source], {...snapshot, [field]: index < 2 ? first : second}, undefined, undefined, session))));
        expect(runtime.requests.mock.calls.map(([origins]) => origins)).toEqual([['A', 'B'], ['C', 'D']]);
    });

    it.each([
        {service: 'microsoft', model: '', enabled: true},
        {service: 'ai', model: 'ai-model', enabled: false},
        {service: 'ai', model: 'mt-only', enabled: true},
    ])('无效 AI 预算变化不撤销 $service/$model 的操作身份或在途缓存复用', async ({service, model, enabled}) => {
        runtime.nativeBatchEnabled = true;
        const first = translationSnapshot({service, model, enableAIMultiSegment: enabled,
            aiMultiSegmentMaxSegments: 2, aiMultiSegmentMaxCharacters: 500});
        const second = {...first, aiMultiSegmentMaxSegments: 32, aiMultiSegmentMaxCharacters: 12_000};
        expect(getTranslationInvocationIdentity(first)).toBe(getTranslationInvocationIdentity(second));
        const session = {active: true, translationSlotCache: new Map(), ...createFullPageRequestSessionState()};
        const source = 'One request keeps its ownership when unrelated AI budgets change.';
        await Promise.all([
            translateTextSlots([source], first, undefined, undefined, session),
            translateTextSlots([source], second, undefined, undefined, session),
        ]);
        expect(runtime.requests).toHaveBeenCalledOnce();
    });

    it.each([
        {aiMultiSegmentMaxSegments: 2, aiMultiSegmentMaxCharacters: 500},
        {aiMultiSegmentMaxSegments: 32, aiMultiSegmentMaxCharacters: 12_000},
    ])('AI 预算 %j 不改变原生服务自适应八槽起步和四千字符上限', async budgets => {
        runtime.nativeBatchEnabled = true;
        const snapshot = translationSnapshot({...budgets, enableAIMultiSegment: true});
        const session = {active: true, translationSlotCache: new Map()};
        await Promise.all(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'].map(source => translateTextSlots(
            [source], snapshot, undefined, undefined, session)));
        expect(runtime.requests.mock.calls.map(([origins]) => origins)).toEqual([
            ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'],
            ['I'],
        ]);
        runtime.requests.mockClear();
        const sources = ['F'.repeat(2_500), 'G'.repeat(1_600)];
        await Promise.all(sources.map(source => translateTextSlots([source], snapshot, undefined, undefined, session)));
        expect(runtime.requests.mock.calls.map(([origins]) => origins)).toEqual(sources.map(source => [source]));
    });

    it('AI 收集窗口使用调用时的原文与配置，外部修改不污染旧请求或会话缓存', async () => {
        const requestController = new AbortController();
        const session: FullPageTranslationSessionCache = {active: true, translationSlotCache: new Map(), translationRequestCache: new Map(),
            requestSignal: requestController.signal, requestControllers: new Set<AbortController>(), requestQueueSessions: new Set()};
        const ids = ['library-a'];
        const excluded = ['de'];
        const firstSnapshot = translationSnapshot({service: 'ai', model: 'ai-model', enableAIMultiSegment: true,
            glossaryIds: ids, excludedLanguages: excluded});
        const originalSnapshot = {...firstSnapshot, glossaryIds: ['library-a'], excludedLanguages: ['de']};
        const origins = ['First paragraph'];
        const first = translateTextSlots(origins, firstSnapshot, undefined, undefined, session);
        origins[0] = 'Edited paragraph';
        origins.push('Injected paragraph');
        firstSnapshot.targetLanguage = 'ja';
        firstSnapshot.model = 'edited-model';
        ids.push('library-b');
        excluded.push('fr');
        const second = translateTextSlots(['Neighbor paragraph'], originalSnapshot, undefined, undefined, session);
        await expect(collectAIRequest(Promise.all([first, second]))).resolves.toEqual([['译:First paragraph'], ['译:Neighbor paragraph']]);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(runtime.requests).toHaveBeenCalledWith(['First paragraph', 'Neighbor paragraph']);
        expect(runtime.requestOptions[0]).toMatchObject({modelOverride: 'ai-model', targetLanguage: 'zh', glossaryIds: ['library-a']});
        await expect(collectAIRequest(translateTextSlots(['First paragraph'], originalSnapshot, undefined, undefined, session)))
            .resolves.toEqual(['译:First paragraph']);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        clearFullPageTranslationRequestCache(session);
    });

    it('逐槽语言过滤等待 provider 期间，修改外部数组不替换跳过槽或注入额外返回值', async () => {
        runtime.clearlyTargetLanguage.mockImplementation((value) => value === '中文原文');
        const response = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(response.promise);
        const origins = ['中文原文', 'Foreign source'];
        const request = translateTextSlots(origins, translationSnapshot());
        origins[0] = 'Edited skipped source';
        origins.push('Injected source');
        response.resolve(['外语译文']);
        await expect(request).resolves.toEqual(['中文原文', '外语译文']);
        expect(runtime.requests).toHaveBeenCalledWith(['Foreign source']);
    });

    it('本地 auto 逐槽翻译只构造一次整段语言检测样本，所有工作者使用相同来源', async () => {
        const origins = Array.from({length: 200}, (_, index) => `Local batch source ${index}.`);
        const sample = origins.join('\n');
        const originalJoin = Array.prototype.join;
        let sampleBuilds = 0;
        const join = vi.spyOn(Array.prototype, 'join').mockImplementation(function (this: string[], separator) {
            if (this.length === origins.length && this[0] === origins[0]) sampleBuilds += 1;
            return originalJoin.call(this, separator);
        });
        let translations: string[];
        try {
            translations = await translateTextSlots(origins, translationSnapshot({service: 'localTranslation', sourceLanguage: 'auto'}));
        } finally {
            join.mockRestore();
        }
        expect(translations).toEqual(origins.map(origin => `译:${origin}`));
        expect(runtime.requestOptions).toHaveLength(200);
        expect(runtime.requestOptions.every(option => option.sourceLanguageDetectionText === sample)).toBe(true);
        expect(sampleBuilds).toBe(1);
    });

    it('AI 多段按完整请求快照分批，并遵守自定义四个文本槽上限', async () => {
        const session = {active: true, translationSlotCache: new Map()};
        const firstModel = translationSnapshot({
            service: 'ai',
            model: 'first-model',
            enableAIMultiSegment: true,
        });
        const secondModel = translationSnapshot({
            service: 'ai',
            model: 'second-model',
            enableAIMultiSegment: true,
        });

        await expect(collectAIRequest(Promise.all([
            translateTextSlots(['First'], firstModel, undefined, undefined, session),
            translateTextSlots(['Second'], secondModel, undefined, undefined, session),
        ]))).resolves.toEqual([['译:First'], ['译:Second']]);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requestOptions.map((options) => options.modelOverride)).toEqual([
            'first-model',
            'second-model',
        ]);

        runtime.requests.mockClear();
        runtime.requestOptions = [];
        runtime.requestContexts = [];
        const enabled = translationSnapshot({
            service: 'ai',
            model: 'ai-model',
            enableAIMultiSegment: true,
            aiMultiSegmentMaxSegments: 4,
        });
        await expect(collectAIRequest(Promise.all([
            translateTextSlots(['A1', 'A2'], enabled, undefined, undefined, session),
            translateTextSlots(['B1', 'B2'], enabled, undefined, undefined, session),
            translateTextSlots(['C1'], enabled, undefined, undefined, session),
        ]))).resolves.toEqual([
            ['译:A1', '译:A2'],
            ['译:B1', '译:B2'],
            ['译:C1'],
        ]);
        expect(runtime.requests.mock.calls.map(([origins]) => origins)).toEqual([
            ['A1', 'A2', 'B1', 'B2'],
            ['C1'],
        ]);
        expect(runtime.requestOptions[0]).toMatchObject({aiMultiSegment: true});
        expect(runtime.requestOptions[1]).not.toHaveProperty('aiMultiSegment');
    });

    it('AI 多段协议错误直接逐槽降级，且普通 provider 错误不放大请求', async () => {
        const session = {active: true, translationSlotCache: new Map()};
        const enabled = translationSnapshot({
            service: 'ai',
            model: 'ai-model',
            enableAIMultiSegment: true,
        });
        let requestCount = 0;
        runtime.requests.mockImplementation(async (origins) => {
            requestCount += 1;
            if (requestCount === 1) {
                throw {
                    kind: 'response',
                    code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID',
                    message: 'localized message may change',
                };
            }
            return origins.map((origin) => `译:${origin}`);
        });

        await expect(collectAIRequest(Promise.all([
            translateTextSlots(['A1', 'A2'], enabled, undefined, undefined, session),
            translateTextSlots(['B1', 'B2'], enabled, undefined, undefined, session),
        ]))).resolves.toEqual([
            ['译:A1', '译:A2'],
            ['译:B1', '译:B2'],
        ]);
        expect(runtime.requests).toHaveBeenCalledTimes(5);
        expect(runtime.requests.mock.calls[0]?.[0]).toEqual(['A1', 'A2', 'B1', 'B2']);
        expect(runtime.requests.mock.calls.slice(1).every(([origins]) => origins.length === 1)).toBe(true);

        runtime.requests.mockReset();
        runtime.requests.mockRejectedValue(new Error('provider unavailable'));
        const freshSession = {active: true, translationSlotCache: new Map()};
        const first = translateTextSlots(['First'], enabled, undefined, undefined, freshSession);
        const second = translateTextSlots(['Second'], enabled, undefined, undefined, freshSession);
        await expect(collectAIRequest(Promise.all([first, second]))).rejects.toThrow('provider unavailable');
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it('AI 在途协议失败后，已进入下一收集窗口的候选也按逐槽回退', async () => {
        const session = {active: true, translationSlotCache: new Map()};
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true});
        const provider = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(provider.promise);
        const first = Promise.all([
            translateTextSlots(['First'], snapshot, undefined, undefined, session),
            translateTextSlots(['Second'], snapshot, undefined, undefined, session),
        ]);
        await vi.advanceTimersByTimeAsync(32);
        expect(runtime.requests).toHaveBeenCalledOnce();
        const queued = translateTextSlots(['Queued one', 'Queued two'], snapshot, undefined, undefined, session);
        provider.reject({kind: 'response', code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID'});
        await expect(first).resolves.toEqual([['译:First'], ['译:Second']]);
        expect(runtime.requests).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(32);
        await expect(queued).resolves.toEqual(['译:Queued one', '译:Queued two']);
        expect(runtime.requests.mock.calls.slice(1).map(([texts]) => texts)).toEqual([
            ['First'], ['Second'], ['Queued one'], ['Queued two'],
        ]);
        expect(runtime.requestOptions.slice(1).every(options => !options.aiMultiSegment && !options.validateTranslationSlots)).toBe(true);
    });

    it('AI 协议熔断后的后续请求立即逐槽执行，不再等待收集窗口', async () => {
        const session = {active: true, translationSlotCache: new Map()};
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true});
        runtime.requests.mockRejectedValueOnce({kind: 'response', code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID'});
        await collectAIRequest(Promise.all([
            translateTextSlots(['First'], snapshot, undefined, undefined, session),
            translateTextSlots(['Second'], snapshot, undefined, undefined, session),
        ]));
        runtime.requests.mockClear();
        runtime.requestOptions = [];
        const timers = vi.getTimerCount();
        await expect(translateTextSlots(['After failure', 'Another slot'], snapshot, undefined, undefined, session))
            .resolves.toEqual(['译:After failure', '译:Another slot']);
        expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([['After failure'], ['Another slot']]);
        expect(runtime.requestOptions.every(options => !options.aiMultiSegment && !options.validateTranslationSlots)).toBe(true);
        expect(vi.getTimerCount()).toBe(timers);
    });

    it('AI 多段共享请求允许取消单个候选，剩余候选仍按原槽位取回结果', async () => {
        const session = {active: true, translationSlotCache: new Map()};
        const enabled = translationSnapshot({
            service: 'ai',
            model: 'ai-model',
            enableAIMultiSegment: true,
        });
        const provider = deferred<string[]>();
        runtime.requests.mockImplementation(() => provider.promise);
        const firstController = new AbortController();
        const secondController = new AbortController();
        const first = translateTextSlots(
            ['First'],
            enabled,
            firstController.signal,
            undefined,
            session,
        );
        const second = translateTextSlots(
            ['Second'],
            enabled,
            secondController.signal,
            undefined,
            session,
        );
        await vi.advanceTimersByTimeAsync(40);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        const sharedSignal = runtime.requestOptions[0]?.signal as AbortSignal;

        firstController.abort();
        await expect(collectAIRequest(first)).rejects.toMatchObject({name: 'AbortError'});
        expect(sharedSignal.aborted).toBe(false);
        provider.resolve(['译:First', '译:Second']);
        await expect(collectAIRequest(second)).resolves.toEqual(['译:Second']);
        expect(runtime.cancelQueue).not.toHaveBeenCalled();
    });

    it('AI 多段收集窗口将单候选失败交回调用方', async () => {
        const session = {active: true, translationSlotCache: new Map()};
        const enabled = translationSnapshot({
            service: 'ai',
            model: 'ai-model',
            enableAIMultiSegment: true,
        });
        runtime.requests.mockRejectedValueOnce(new Error('single candidate failed'));

        await expect(collectAIRequest(translateTextSlots(
            [undefined as never],
            enabled,
            undefined,
            undefined,
            session,
        ))).rejects.toThrow('single candidate failed');
        expect(runtime.requests).toHaveBeenCalledWith(['']);
    });

    it('AI 多段刷新队列时丢弃已经取消的待处理任务', async () => {
        const session = {active: true, translationSlotCache: new Map()};
        const enabled = translationSnapshot({
            service: 'ai',
            model: 'ai-model',
            enableAIMultiSegment: true,
        });
        const controller = new AbortController();
        const previousTimers = vi.getTimerCount();
        const result = translateTextSlots(
            ['Cancelled before flush'],
            enabled,
            controller.signal,
            undefined,
            session,
        );
        expect(vi.getTimerCount()).toBe(previousTimers + 1);

        controller.abort();
        await expect(result).rejects.toMatchObject({name: 'AbortError'});
        expect(vi.getTimerCount()).toBe(previousTimers);
        await vi.advanceTimersByTimeAsync(40);
        expect(runtime.requests).not.toHaveBeenCalled();
    });

    it.each([
        {stage: '取批', cancelledAt: 4},
        {stage: '执行', cancelledAt: 5},
    ])('AI 多段在 $stage 前再次检查信号并忽略已经取消的批次', async ({cancelledAt}) => {
        const session = {active: true, translationSlotCache: new Map()};
        const enabled = translationSnapshot({
            service: 'ai',
            model: 'ai-model',
            enableAIMultiSegment: true,
        });
        let abortedReads = 0;
        let abortListener: (() => void) | undefined;
        const stagedSignal = {
            get aborted() {
                abortedReads += 1;
                return abortedReads >= cancelledAt;
            },
            addEventListener: (_type: string, listener: EventListener) => {
                abortListener = () => listener({type: 'abort'} as Event);
            },
            removeEventListener: vi.fn(),
        } as unknown as AbortSignal;

        const result = translateTextSlots(
            ['Cancelled before execution'],
            enabled,
            stagedSignal,
            undefined,
            session,
        );
        await vi.advanceTimersByTimeAsync(40);
        expect(runtime.requests).not.toHaveBeenCalled();

        abortListener?.();
        await expect(collectAIRequest(result)).rejects.toMatchObject({name: 'AbortError'});
    });

    it('AI 单候选排队后清空调用者数组仍使用原快照，取消由 AbortSignal 表达', async () => {
        const session = {active: true, translationSlotCache: new Map()};
        const enabled = translationSnapshot({
            service: 'ai',
            model: 'ai-model',
            enableAIMultiSegment: true,
        });
        const origins = ['Removed before execution'];
        const result = translateTextSlots(origins, enabled, undefined, undefined, session);

        origins.length = 0;
        await expect(collectAIRequest(result)).resolves.toEqual(['译:Removed before execution']);
        expect(runtime.requests).toHaveBeenCalledWith(['Removed before execution']);
    });

    it.each([false, true])('AI 多段共享请求在全部候选取消后终止底层批次，复用信号=%s', async sharedCallerSignal => {
        const session = {active: true, translationSlotCache: new Map()};
        const enabled = translationSnapshot({
            service: 'ai',
            model: 'ai-model',
            enableAIMultiSegment: true,
        });
        const provider = deferred<string[]>();
        runtime.requests.mockImplementation(() => provider.promise);
        const firstController = new AbortController();
        const secondController = sharedCallerSignal ? firstController : new AbortController();
        const first = translateTextSlots(['First'], enabled, firstController.signal, undefined, session);
        const second = translateTextSlots(['Second'], enabled, secondController.signal, undefined, session);
        await vi.advanceTimersByTimeAsync(40);
        const sharedSignal = runtime.requestOptions[0]?.signal as AbortSignal;
        const sharedAborted = vi.fn();
        sharedSignal.addEventListener('abort', sharedAborted);

        firstController.abort();
        expect(sharedSignal.aborted).toBe(sharedCallerSignal);
        secondController.abort();
        await Promise.all([
            expect(first).rejects.toMatchObject({name: 'AbortError'}),
            expect(second).rejects.toMatchObject({name: 'AbortError'}),
        ]);
        expect(sharedSignal.aborted).toBe(true);
        expect(sharedAborted).toHaveBeenCalledOnce();
        expect(runtime.cancelQueue).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({name: 'AbortError'}));

        const providerAbort = new Error('provider aborted');
        providerAbort.name = 'AbortError';
        provider.reject(providerAbort);
        await Promise.resolve();
    });

    it('AI 多段共享请求保留未取消候选的 AbortError 并跳过重复拒绝', async () => {
        const session = {active: true, translationSlotCache: new Map()};
        const enabled = translationSnapshot({
            service: 'ai',
            model: 'ai-model',
            enableAIMultiSegment: true,
        });
        const provider = deferred<string[]>();
        runtime.requests.mockImplementation(() => provider.promise);
        const firstController = new AbortController();
        const first = translateTextSlots(['First'], enabled, firstController.signal, undefined, session);
        const second = translateTextSlots(['Second'], enabled, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(40);

        firstController.abort();
        await expect(collectAIRequest(first)).rejects.toMatchObject({name: 'AbortError'});
        const providerAbort = new Error('provider aborted');
        providerAbort.name = 'AbortError';
        provider.reject(providerAbort);
        await expect(collectAIRequest(second)).rejects.toBe(providerAbort);
    });

    it('AI 多段共享请求将非对象 provider 失败原样传给所有候选', async () => {
        const session = {active: true, translationSlotCache: new Map()};
        const enabled = translationSnapshot({
            service: 'ai',
            model: 'ai-model',
            enableAIMultiSegment: true,
        });
        runtime.requests.mockRejectedValue('primitive provider failure');

        const first = translateTextSlots(['First'], enabled, undefined, undefined, session);
        const second = translateTextSlots(['Second'], enabled, undefined, undefined, session);
        await collectAIRequest(Promise.all([
            expect(first).rejects.toBe('primitive provider failure'),
            expect(second).rejects.toBe('primitive provider failure'),
        ]));
    });

    it('AI 多段逐槽回退立即发布先完成的候选，不等待较慢的邻段', async () => {
        const session = {active: true, translationSlotCache: new Map()};
        const snapshot = translationSnapshot({service: 'ai', enableAIMultiSegment: true});
        const slow = deferred<string[]>();
        const onReady = vi.fn();
        runtime.requests.mockRejectedValueOnce({kind: 'response', code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID'});
        runtime.requests.mockReturnValueOnce(slow.promise);
        const first = translateTextSlots(['Slow'], snapshot, undefined, undefined, session);
        const second = translateTextSlots(['Ready'], snapshot, undefined, undefined, session).then(onReady);
        try {
            await vi.advanceTimersByTimeAsync(32);
            expect(runtime.requests.mock.calls.map(([texts]) => texts)).toEqual([['Slow', 'Ready'], ['Slow'], ['Ready']]);
            expect(onReady).toHaveBeenCalledExactlyOnceWith(['译:Ready']);
        } finally {
            slow.resolve(['慢译文']);
            await Promise.all([first, second]);
        }
        await expect(first).resolves.toEqual(['慢译文']);
    });

    it('AI 多段协议回退隔离已取消候选并分别发布成功与失败结果', async () => {
        const session = {active: true, translationSlotCache: new Map()};
        const enabled = translationSnapshot({
            service: 'ai',
            model: 'ai-model',
            enableAIMultiSegment: true,
        });
        let abortedReads = 0;
        let abortListener: (() => void) | undefined;
        const stagedSignal = {
            get aborted() {
                abortedReads += 1;
                return abortedReads >= 5;
            },
            addEventListener: (_type: string, listener: EventListener) => {
                abortListener = () => listener({type: 'abort'} as Event);
            },
            removeEventListener: vi.fn(),
        } as unknown as AbortSignal;
        let requestCount = 0;
        runtime.requests.mockImplementation(async (origins) => {
            requestCount += 1;
            if (requestCount === 1) {
                throw {kind: 'response', code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID'};
            }
            if (origins[0] === 'Broken') throw new Error('fallback slot failed');
            return origins.map((origin) => `译:${origin}`);
        });
        const cancelled = translateTextSlots(['Cancelled'], enabled, stagedSignal, undefined, session);
        const broken = translateTextSlots(['Broken'], enabled, undefined, undefined, session);
        const healthy = translateTextSlots(['Healthy'], enabled, undefined, undefined, session);
        await expect(collectAIRequest(broken)).rejects.toThrow('fallback slot failed');
        await expect(collectAIRequest(healthy)).resolves.toEqual(['译:Healthy']);
        expect(runtime.requests).toHaveBeenCalledTimes(3);

        abortListener?.();
        await expect(collectAIRequest(cancelled)).rejects.toMatchObject({name: 'AbortError'});
    });

    it('逐槽回退在兄弟失败和调用方取消时终止整个队列', async () => {
        const snapshot = translationSnapshot({service: 'custom-provider'});
        const queueSession = {} as never;
        runtime.requests.mockImplementation(async (origins) => {
            if (origins[0] === 'Broken') throw new Error('slot failed');
            return origins.map((origin) => `译:${origin}`);
        });
        await expect(translateTextSlots(
            ['Broken', 'Healthy'],
            snapshot,
            undefined,
            queueSession,
        )).rejects.toThrow('slot failed');
        expect(runtime.cancelQueue).toHaveBeenCalledWith(queueSession, expect.any(Error));

        const alreadyAborted = new AbortController();
        alreadyAborted.abort();
        await expect(translateTextSlots(['Cancelled'], snapshot, alreadyAborted.signal))
            .rejects.toMatchObject({name: 'AbortError'});

        const controller = new AbortController();
        const slots = Array.from({length: 3}, () => deferred<string[]>());
        let requestIndex = 0;
        runtime.requests.mockImplementation(() => {
            requestIndex += 1;
            if (requestIndex === 1) return Promise.resolve(['combined packet']);
            return slots[requestIndex - 2]!.promise;
        });
        const cancelledFallback = translateTextSlots(
            ['One', 'Two', 'Three', 'Four'],
            snapshot,
            controller.signal,
            queueSession,
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        controller.abort();
        slots.forEach((slot, index) => slot.resolve([`译:${index}`]));
        await expect(cancelledFallback).rejects.toMatchObject({name: 'AbortError'});

        replaceGlobal('DOMException', class ThrowingDomException {
            constructor() {
                throw new Error('DOMException unavailable');
            }
        } as unknown as typeof DOMException);
        await expect(translateTextSlots(['Cancelled'], snapshot, alreadyAborted.signal))
            .rejects.toMatchObject({name: 'AbortError'});
    });

    it('全文会话合并相同的在途请求，候选取消只停止自身等待', async () => {
        const snapshot = translationSnapshot({service: 'custom-provider', model: 'custom-model'});
        Object.defineProperty(document, 'location', {
            configurable: true,
            value: {href: 'https://example.test/first-route'},
        });
        const requestController = new AbortController();
        const session = {
            active: true,
            translationSlotCache: new Map(),
            translationRequestCache: new Map(),
            requestSignal: requestController.signal,
            requestQueueSessions: new Set<TranslationQueueSession>(),
            requestControllers: new Set<AbortController>(),
        };
        const provider = deferred<string[]>();
        runtime.requests.mockImplementation(() => provider.promise);
        const firstController = new AbortController();
        const secondController = new AbortController();

        const first = translateTextSlots(
            ['Remounted paragraph'],
            snapshot,
            firstController.signal,
            undefined,
            session,
        );
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        const providerSignal = runtime.requestOptions[0]?.signal as AbortSignal;
        expect(providerSignal).not.toBe(requestController.signal);
        expect([...session.requestControllers].map((controller) => controller.signal)).toContain(providerSignal);
        expect(session.requestQueueSessions.size).toBe(1);
        expect(runtime.requestOptions[0]?.queueSession).toBe([...session.requestQueueSessions][0]);

        firstController.abort();
        await expect(first).rejects.toMatchObject({name: 'AbortError'});
        expect(requestController.signal.aborted).toBe(false);

        // 框架重挂会短暂让 waiter 归零；宽限期内的新 owner 必须接管原请求。
        const second = translateTextSlots(
            ['Remounted paragraph'],
            snapshot,
            secondController.signal,
            undefined,
            session,
        );
        await vi.advanceTimersByTimeAsync(250);
        expect(providerSignal.aborted).toBe(false);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        provider.resolve(['重挂段落']);
        await expect(second).resolves.toEqual(['重挂段落']);
        expect(session.requestQueueSessions.size).toBe(0);
        await expect(translateTextSlots(
            ['Remounted paragraph'],
            snapshot,
            undefined,
            undefined,
            session,
        )).resolves.toEqual(['重挂段落']);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        // Thinking 会改变 provider 输出，必须进入会话级整请求缓存身份。
        await expect(translateTextSlots(
            ['Remounted paragraph'],
            {...snapshot, thinking: true},
            undefined,
            undefined,
            session,
        )).resolves.toEqual(['重挂段落']);
        expect(runtime.requests).toHaveBeenCalledTimes(2);

        // SPA 在相同标题下换路由时，页面上下文可能已经改变，不能复用上一 URL 的结果。
        document.location.href = 'https://example.test/second-route';
        await expect(translateTextSlots(
            ['Remounted paragraph'],
            snapshot,
            undefined,
            undefined,
            session,
        )).resolves.toEqual(['重挂段落']);
        expect(runtime.requests).toHaveBeenCalledTimes(3);
    });

    it('最后一个调用方离开且超过重挂宽限期后取消无消费者底层请求', async () => {
        const snapshot = translationSnapshot({service: 'custom-provider'});
        const sessionState = createFullPageRequestSessionState();
        const session = {active: true, translationSlotCache: new Map(), ...sessionState};
        const provider = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => provider.promise);
        const caller = new AbortController();

        const result = translateTextSlots(
            ['Removed before provider starts'],
            snapshot,
            caller.signal,
            undefined,
            session,
        );
        const providerSignal = runtime.requestOptions[0]?.signal as AbortSignal;
        expect(providerSignal.aborted).toBe(false);

        caller.abort();
        await expect(result).rejects.toMatchObject({name: 'AbortError'});
        await vi.advanceTimersByTimeAsync(249);
        expect(providerSignal.aborted).toBe(false);
        expect(runtime.cancelQueue).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(providerSignal.aborted).toBe(true);
        expect(runtime.cancelQueue).toHaveBeenCalledOnce();
        expect(session.translationRequestCache.size).toBe(0);

        const providerAbort = new Error('provider aborted');
        providerAbort.name = 'AbortError';
        provider.reject(providerAbort);
        await vi.waitFor(() => {
            expect(session.requestControllers.size).toBe(0);
            expect(session.requestQueueSessions.size).toBe(0);
        });
    });

    it('部分重叠批次不复用属于另一整请求取消域的未结算槽', async () => {
        const snapshot = translationSnapshot({service: 'microsoft'});
        const session = {
            active: true,
            translationSlotCache: new Map(),
            ...createFullPageRequestSessionState(),
        };
        const firstProvider = deferred<string[]>();
        const secondProvider = deferred<string[]>();
        runtime.requests
            .mockImplementationOnce(() => firstProvider.promise)
            .mockImplementationOnce(() => secondProvider.promise);
        const firstOwner = new AbortController();

        const first = translateTextSlots(
            ['Shared slot', 'First-only slot'],
            snapshot,
            firstOwner.signal,
            undefined,
            session,
        );
        const second = translateTextSlots(
            ['Shared slot', 'Second-only slot'],
            snapshot,
            undefined,
            undefined,
            session,
        );

        expect(runtime.requests).toHaveBeenNthCalledWith(1, ['Shared slot', 'First-only slot']);
        expect(runtime.requests).toHaveBeenNthCalledWith(2, ['Shared slot', 'Second-only slot']);
        const firstProviderSignal = runtime.requestOptions[0]?.signal as AbortSignal;
        const secondProviderSignal = runtime.requestOptions[1]?.signal as AbortSignal;

        firstOwner.abort();
        await expect(first).rejects.toMatchObject({name: 'AbortError'});
        await vi.advanceTimersByTimeAsync(250);
        expect(firstProviderSignal.aborted).toBe(true);
        expect(secondProviderSignal.aborted).toBe(false);

        const providerAbort = new Error('first provider aborted');
        providerAbort.name = 'AbortError';
        firstProvider.reject(providerAbort);
        secondProvider.resolve(['共享译文', '第二批译文']);
        await expect(second).resolves.toEqual(['共享译文', '第二批译文']);
    });

    it('已结束的全文会话信号在 provider 前中止请求并清除 AbortError 条目', async () => {
        const snapshot = translationSnapshot({service: 'custom-provider'});
        const requestController = new AbortController();
        requestController.abort();
        const session = {
            active: true,
            translationSlotCache: new Map(),
            translationRequestCache: new Map(),
            requestSignal: requestController.signal,
            requestQueueSessions: new Set<TranslationQueueSession>(),
            requestControllers: new Set<AbortController>(),
            pageContextGeneration: 0,
        };

        await expect(translateTextSlots(
            ['Must not reach provider'],
            snapshot,
            undefined,
            undefined,
            session,
        )).rejects.toMatchObject({name: 'AbortError'});
        expect(runtime.requests).not.toHaveBeenCalled();
        expect(session.translationRequestCache.size).toBe(0);
        expect(() => clearFullPageTranslationRequestCache({})).not.toThrow();
    });

    it('AI 页面上下文代次变化后不复用相同 URL 与原文的旧会话结果', async () => {
        const snapshot = translationSnapshot({
            service: 'ai',
            model: 'ai-model',
            enableAIContext: true,
        });
        const session = {
            active: true,
            translationSlotCache: new Map(),
            translationConfig: snapshot,
            ...createFullPageRequestSessionState(),
        };

        await expect(translateTextSlots(
            ['Context-sensitive paragraph'],
            snapshot,
            undefined,
            undefined,
            session,
        )).resolves.toEqual(['译:Context-sensitive paragraph']);
        await expect(translateTextSlots(
            ['Context-sensitive paragraph'],
            snapshot,
            undefined,
            undefined,
            session,
        )).resolves.toEqual(['译:Context-sensitive paragraph']);
        expect(runtime.requests).toHaveBeenCalledOnce();

        invalidateContextSensitiveRequestCache(session);
        expect(session.pageContextGeneration).toBe(1);
        expect(session.translationRequestCache.size).toBe(0);

        await expect(translateTextSlots(
            ['Context-sensitive paragraph'],
            snapshot,
            undefined,
            undefined,
            session,
        )).resolves.toEqual(['译:Context-sensitive paragraph']);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
    });

    it('AI 页面上下文变化保留失败墓碑，只有显式清理才允许再次请求', async () => {
        const snapshot = translationSnapshot({
            service: 'ai',
            model: 'ai-model',
            enableAIContext: true,
        });
        const session = {
            active: true,
            translationSlotCache: new Map(),
            translationConfig: snapshot,
            ...createFullPageRequestSessionState(),
        };
        runtime.requests.mockRejectedValue(new Error('provider unavailable'));

        await expect(translateTextSlots(
            ['Failed context-sensitive paragraph'], snapshot, undefined, undefined, session,
        )).rejects.toThrow('provider unavailable');
        expect(runtime.requests).toHaveBeenCalledOnce();

        invalidateContextSensitiveRequestCache(session);
        await expect(translateTextSlots(
            ['Failed context-sensitive paragraph'], snapshot, undefined, undefined, session,
        )).rejects.toThrow('provider unavailable');
        expect(runtime.requests).toHaveBeenCalledOnce();

        invalidateFullPageRequestSessionCache(session);
        await expect(translateTextSlots(
            ['Failed context-sensitive paragraph'], snapshot, undefined, undefined, session,
        )).rejects.toThrow('provider unavailable');
        expect(runtime.requests).toHaveBeenCalledTimes(2);
    });

    it('用户清理缓存后旧在途结果可以返回当前 owner，但不会重新进入会话缓存', async () => {
        const snapshot = translationSnapshot({service: 'custom-provider'});
        const session = {
            active: true,
            translationSlotCache: new Map(),
            ...createFullPageRequestSessionState(),
        };
        const provider = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => provider.promise);

        const beforeClear = translateTextSlots(
            ['Pending during explicit cache clear'],
            snapshot,
            undefined,
            undefined,
            session,
        );
        expect(session.translationRequestCache.size).toBe(1);

        invalidateFullPageRequestSessionCache(session);
        expect(session.pageContextGeneration).toBe(1);
        expect(session.translationRequestCache.size).toBe(0);

        provider.resolve(['清理前已开始的结果']);
        await expect(beforeClear).resolves.toEqual(['清理前已开始的结果']);
        expect(session.translationRequestCache.size).toBe(0);

        await expect(translateTextSlots(
            ['Pending during explicit cache clear'],
            snapshot,
            undefined,
            undefined,
            session,
        )).resolves.toEqual(['译:Pending during explicit cache clear']);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
    });

    it('全文请求缓存淘汰最旧请求，且过期失败不能删除同 key 的新条目', async () => {
        const snapshot = translationSnapshot({service: 'custom-provider'});
        const requestController = new AbortController();
        const session = {
            active: true,
            translationSlotCache: new Map(),
            translationRequestCache: new Map(),
            requestSignal: requestController.signal,
            requestQueueSessions: new Set<TranslationQueueSession>(),
            requestControllers: new Set<AbortController>(),
        };
        const stale = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => stale.promise);

        const staleResult = translateTextSlots(['Stale request'], snapshot, undefined, undefined, session);
        await Promise.all(Array.from({length: 512}, (_, index) =>
            translateTextSlots([`Fresh request ${index}`], snapshot, undefined, undefined, session)));

        expect(session.translationRequestCache.size).toBe(512);
        expect(runtime.requests).toHaveBeenCalledTimes(513);
        await expect(translateTextSlots(
            ['Stale request'],
            snapshot,
            undefined,
            undefined,
            session,
        )).resolves.toEqual(['译:Stale request']);
        expect(runtime.requests).toHaveBeenCalledTimes(514);

        stale.reject(new Error('stale request failed'));
        await expect(staleResult).rejects.toThrow('stale request failed');
        await expect(translateTextSlots(
            ['Stale request'],
            snapshot,
            undefined,
            undefined,
            session,
        )).resolves.toEqual(['译:Stale request']);
        expect(runtime.requests).toHaveBeenCalledTimes(514);

        runtime.requests.mockClear();
        runtime.requests.mockRejectedValueOnce(new Error('current request failed'));
        const failedSession = {
            active: true,
            translationSlotCache: new Map(),
            translationRequestCache: new Map(),
            requestSignal: new AbortController().signal,
            requestQueueSessions: new Set<TranslationQueueSession>(),
            requestControllers: new Set<AbortController>(),
        };
        await expect(translateTextSlots(
            ['Retry after failure'],
            snapshot,
            undefined,
            undefined,
            failedSession,
        )).rejects.toThrow('current request failed');
        expect(failedSession.translationRequestCache.size).toBe(1);

        await expect(translateTextSlots(
            ['Retry after failure'],
            snapshot,
            undefined,
            undefined,
            failedSession,
        )).rejects.toThrow('current request failed');
        expect(runtime.requests).toHaveBeenCalledOnce();

        await expect(translateTextSlots(
            ['Retry after failure'],
            snapshot,
            undefined,
            undefined,
            failedSession,
            true,
        )).resolves.toEqual(['译:Retry after failure']);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
    });

    it('批量会话按配置去重、复用、校验异常响应并限制缓存容量', async () => {
        const snapshot = translationSnapshot({service: 'freeTranslation'});
        const session = {active: true, translationSlotCache: new Map()};
        expect(await translateTextSlots(['Same', 'Same'], snapshot, undefined, {} as never, session))
            .toEqual(['译:Same', '译:Same']);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(session.translationSlotCache.size).toBe(1);
        expect(runtime.requestOptions.at(-1)).toMatchObject({useCache: true});

        await translateTextSlots(['Same'], snapshot, undefined, undefined, session);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        runtime.requests.mockResolvedValueOnce([]);
        expect(await translateTextSlots(['Invalid'], snapshot, undefined, undefined, session)).toEqual([]);
        expect(session.translationSlotCache.size).toBe(0);

        runtime.requests.mockResolvedValueOnce([42] as never);
        expect(await translateTextSlots(['Non-string'], snapshot, undefined, undefined, session)).toEqual([]);
        expect(session.translationSlotCache.size).toBe(0);

        runtime.requests.mockRejectedValueOnce(new Error('current request failed'));
        await expect(translateTextSlots(['Rejected'], snapshot, undefined, undefined, session))
            .rejects.toThrow('current request failed');
        expect(session.translationSlotCache.size).toBe(0);

        const manyOrigins = Array.from({length: 513}, (_, index) => `Slot ${index}`);
        runtime.requests.mockImplementationOnce(async (origins) => origins.map((origin) => `译:${origin}`));
        expect(await translateTextSlots(manyOrigins, snapshot, undefined, undefined, session)).toHaveLength(513);
        expect(session.translationSlotCache.size).toBe(512);

        const inactiveSession = {active: false, translationSlotCache: new Map()};
        await translateTextSlots(['Inactive'], snapshot, undefined, undefined, inactiveSession);
        expect(inactiveSession.translationSlotCache.size).toBe(0);
        expect(runtime.requestOptions.at(-1)).toMatchObject({useCache: true});
        await translateTextSlots(['Cache disabled'], {...snapshot, useCache: false}, undefined, undefined, inactiveSession);
        expect(runtime.requestOptions.at(-1)).toMatchObject({useCache: false});
    });

    it('同一槽的并发请求只允许最新缓存条目改变 settled 或执行失败清理', async () => {
        const snapshot = translationSnapshot();
        const session = {active: true, translationSlotCache: new Map()};
        const oldRequest = deferred<string[]>();
        const newRequest = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(oldRequest.promise).mockReturnValueOnce(newRequest.promise);
        const oldResult = translateTextSlots(['Concurrent'], snapshot, undefined, undefined, session);
        const newResult = translateTextSlots(['Concurrent'], snapshot, undefined, undefined, session);
        oldRequest.resolve(['旧结果']);
        await expect(oldResult).resolves.toEqual(['旧结果']);
        newRequest.resolve(['新结果']);
        await expect(newResult).resolves.toEqual(['新结果']);
        expect(session.translationSlotCache.size).toBe(1);

        const staleFailure = deferred<string[]>();
        const replacement = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(staleFailure.promise).mockReturnValueOnce(replacement.promise);
        const rejected = translateTextSlots(['Retry'], snapshot, undefined, undefined, session);
        const accepted = translateTextSlots(['Retry'], snapshot, undefined, undefined, session);
        staleFailure.reject(new Error('stale request failed'));
        await expect(rejected).rejects.toThrow('stale request failed');
        replacement.resolve(['恢复结果']);
        await expect(accepted).resolves.toEqual(['恢复结果']);
        expect(session.translationSlotCache.size).toBe(2);
    });

    it.each([
        {label: "默认参数", invocation: undefined},
        {label: "显式 continuous=false", invocation: {delayMs: 40, continuous: false}},
    ] as const)("$label 的单次悬浮调用恢复全文中的当前段落，且不会被当前会话重新排队", async ({invocation}) => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="prose">Restore only this paragraph.</p>';
        const paragraph = document.querySelector<HTMLElement>("#prose")!;
        const candidate = {element: paragraph, kind: "content" as const, reason: "paragraph"};
        setLayoutBox(paragraph, 640, 90);
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(paragraph, true);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(paragraph.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);

        // 真实 Control 释放与显式 continuous=false 都是单次切换：
        // 恢复当前目标，但保持全文会话活跃。
        if (invocation) handleTranslation(20, 20, invocation);
        else handleTranslation(20, 20);
        await finishScheduledWork();

        expect(isFullPageTranslationActive()).toBe(true);
        expect(getTranslationState(paragraph)).toBeUndefined();
        expect(paragraph.textContent).toBe("Restore only this paragraph.");
        expect(paragraph.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(0);

        // 浏览器会把扩展恢复操作作为 mutation 送达；重扫必须记住显式取消，不能再次翻译。
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "childList",
            target: paragraph,
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(paragraph.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(0);

        // 取消只限定在当前会话；启动新的全文会话后仍允许再次翻译该段落。
        restoreOriginalContent();
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances.at(-1)!.emit(paragraph, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
    });

    it.each(['unchanged', 'rewritten'] as const)(
        '局部恢复的同 Node 移除再插入后按当前原文保留或解除取消：%s',
        async (sourceChange) => {
            runtime.config.display = 1;
            document.body.innerHTML = '<section id="container"><p id="owner">A restored paragraph keeps its node identity.</p></section>';
            const container = document.querySelector<HTMLElement>('#container')!;
            const owner = document.querySelector<HTMLElement>('#owner')!;
            const source = owner.firstChild as Text;
            const candidate = {element: owner, kind: 'content' as const, reason: 'restored-node'};
            runtime.candidates = [candidate];
            setLayoutBox(owner, 640, 90);
            setViewportRect(owner, 100);
            Object.defineProperty(window, 'innerWidth', {configurable: true, value: 800});
            Object.defineProperty(window, 'innerHeight', {configurable: true, value: 600});
            autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(50);
            const intersection = TestIntersectionObserver.instances[0]!;
            intersection.emit(owner, true);
            await finishScheduledWork();
            expect(getTranslationState(owner)?.phase).toBe('translated');
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            expect(restoreTranslationOwner(owner)).toBe(true);
            expect(owner.firstChild).toBe(source);

            owner.remove();
            expect(owner.isConnected).toBe(false);
            TestMutationObserver.instances[0]!.emit([{
                type: 'childList', target: container, addedNodes: [], removedNodes: [owner],
            } as unknown as MutationRecord]);
            await finishScheduledWork();
            if (sourceChange === 'rewritten') source.data = 'The host now presents a different readable paragraph.';
            container.appendChild(owner);
            expect(owner.firstChild).toBe(source);
            expect(owner.isConnected).toBe(true);
            TestMutationObserver.instances[0]!.emit([{
                type: 'childList', target: container, addedNodes: [owner], removedNodes: [],
            } as unknown as MutationRecord]);
            await finishScheduledWork();
            intersection.emit(owner, true);
            await finishScheduledWork();

            expect(isFullPageTranslationActive()).toBe(true);
            if (sourceChange === 'unchanged') {
                expect(runtime.requests).toHaveBeenCalledTimes(1);
                expect(getTranslationState(owner)).toBeUndefined();
                expect(owner.textContent).toBe('A restored paragraph keeps its node identity.');
                expect(owner.querySelector('[data-fr-translation-owned="true"]')).toBeNull();
            } else {
                expect(runtime.requests).toHaveBeenCalledTimes(2);
                expect(runtime.requests).toHaveBeenLastCalledWith(['The host now presents a different readable paragraph.']);
                expect(getTranslationState(owner)?.phase).toBe('translated');
                expect(owner.querySelector('.fluent-read-bilingual-content')?.textContent)
                    .toBe('译:The host now presents a different readable paragraph.');
            }
        },
    );

    it('恢复多 Text 合成段后，首 key 同文替换仍由后续原 Text 保留取消，新文案可重新翻译', async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<div id="host"><p>Independent block.</p></div>';
        const host = document.querySelector<HTMLElement>('#host')!;
        const block = host.firstChild!;
        const first = document.createTextNode('First readable part. ');
        const second = document.createTextNode('Second readable part.');
        host.insertBefore(first, block);
        host.insertBefore(second, block);
        const candidate = {element: host, nodes: [first, second], kind: 'content' as const, reason: 'generic-inline-run'};
        runtime.candidates = [candidate];
        setLayoutBox(host, 640, 100);
        setViewportRect(host, 100);
        Object.defineProperty(window, 'innerWidth', {configurable: true, value: 800});
        Object.defineProperty(window, 'innerHeight', {configurable: true, value: 600});
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const intersection = TestIntersectionObserver.instances[0]!;
        intersection.emit(host, true);
        await finishScheduledWork();
        const segment = host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        expect(getTranslationState(segment)?.phase).toBe('translated');
        expect(getTranslationState(segment)?.sourceTextNodes).toEqual([first, second]);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(restoreTranslationOwner(segment)).toBe(true);
        expect(segment.isConnected).toBe(false);
        expect(first.parentNode).toBe(host);
        expect(second.parentNode).toBe(host);

        const replacement = document.createTextNode(first.data);
        first.replaceWith(replacement);
        runtime.candidates = [{...candidate, nodes: [replacement, second]}];
        TestMutationObserver.instances[0]!.emit([{
            type: 'childList', target: host, addedNodes: [replacement], removedNodes: [first],
        } as unknown as MutationRecord]);
        await finishScheduledWork();
        intersection.emit(host, true);
        await finishScheduledWork();
        expect(first.isConnected).toBe(false);
        expect(second.isConnected).toBe(true);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(host.querySelector('[data-fr-translation-segment="true"]')).toBeNull();
        expect(host.querySelector('[data-fr-translation-owned="true"]')).toBeNull();

        const oldValue = second.data;
        second.data = 'The later text now contains new readable prose.';
        TestMutationObserver.instances[0]!.emit([{
            type: 'characterData', target: second, oldValue, addedNodes: [], removedNodes: [],
        } as unknown as MutationRecord]);
        await finishScheduledWork();
        intersection.emit(host, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requests).toHaveBeenLastCalledWith(['First readable part. The later text now contains new readable prose.']);
        expect(host.querySelector('.fluent-read-bilingual-content')?.textContent)
            .toBe('译:First readable part. The later text now contains new readable prose.');
        expect(second.isConnected).toBe(true);
        expect(block.parentNode).toBe(host);
    });

    it('实际区域 toggle 恢复当前全文 owner 后不被 mutation 重译，整体恢复后的新会话仍可翻译', async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="owner"><strong id="selected">Restore the translated owner around this selected region.</strong></p>';
        const owner = document.querySelector<HTMLElement>('#owner')!;
        const selected = document.querySelector<HTMLElement>('#selected')!;
        const originalText = selected.firstChild!;
        runtime.candidates = [{element: owner, kind: 'content', reason: 'section-owner'}];
        setLayoutBox(owner, 640, 90);
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(owner, true);
        await finishScheduledWork();
        const wrapper = owner.querySelector('.fluent-read-bilingual-content')!;
        expect(getTranslationState(owner)?.phase).toBe('translated');
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        // 使用实际区域盘点和恢复入口；这里不 mock toggle/restoreTranslationOwner。
        await expect(toggleTranslationSection(selected)).resolves.toEqual({
            action: 'restored', translated: 0, failed: 0, unchanged: 0, restored: 1,
        });
        expect(getTranslationState(owner)).toBeUndefined();
        expect(selected.firstChild).toBe(originalText);
        expect(wrapper.isConnected).toBe(false);
        TestMutationObserver.instances[0]!.emit([{
            type: 'childList', target: owner, addedNodes: [], removedNodes: [wrapper],
        } as unknown as MutationRecord]);
        await finishScheduledWork();
        TestIntersectionObserver.instances[0]!.emit(owner, true);
        await finishScheduledWork();
        expect(isFullPageTranslationActive()).toBe(true);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();

        restoreOriginalContent();
        expect(isFullPageTranslationActive()).toBe(false);
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances.at(-1)!.emit(owner, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(getTranslationState(owner)?.phase).toBe('translated');
        expect(selected.firstChild).toBe(originalText);
        expect(owner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
    });

    it.each([
        {label: "0ms", delayMs: 0},
        {label: "120ms", delayMs: 120},
    ] as const)("$label continuous=true 连续悬浮重复命中已译句子时保持状态、译文节点和请求稳定", async ({delayMs}) => {
        runtime.config.display = 1;
        document.body.innerHTML = '<article data-testid="tweet"><div id="tweet-text" data-testid="tweetText">Hovering across this translated X post stays stable.</div></article>';
        const tweetText = document.querySelector<HTMLElement>("#tweet-text")!;
        const candidate = {element: tweetText, kind: "content" as const, reason: "x-post-text", adapterId: "x"};
        setLayoutBox(tweetText, 620, 96);
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(tweetText, true);
        await finishScheduledWork();

        const wrapper = tweetText.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        const state = getTranslationState(tweetText)!;
        expect(state.phase).toBe("translated");
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        for (const y of [20, 34]) {
            handleTranslation(20, y, {delayMs, continuous: true});
            await finishScheduledWork();

            expect(isFullPageTranslationActive()).toBe(true);
            expect(getTranslationState(tweetText)).toBe(state);
            expect(wrapper.isConnected).toBe(true);
            expect(tweetText.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
            expect(tweetText.querySelector(".fluent-read-bilingual-content")).toBe(wrapper);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        }
    });

    it("超深候选的有界结构快照溢出后，连续悬浮仍保持同一译文且不重复请求", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<div id="deep-hover"></div>';
        const owner = document.querySelector<HTMLElement>('#deep-hover')!;
        let deepest = owner;
        for (let depth = 0; depth < 140; depth += 1) {
            const child = document.createElement('span');
            deepest.appendChild(child);
            deepest = child;
        }
        deepest.textContent = 'Deep hover source remains stable.';
        const candidate = {element: owner, kind: 'content' as const, reason: 'deep-prose'};
        setLayoutBox(owner, 620, 96);
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;

        handleTranslation(20, 20, {continuous: true});
        await finishScheduledWork();
        const state = getTranslationState(owner)!;
        const wrapper = owner.querySelector<HTMLElement>('.fluent-read-bilingual-content')!;
        expect(state.sourceStructureSignature).toBe('overflow');
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        for (const y of [24, 36, 48]) {
            handleTranslation(20, y, {continuous: true});
            await finishScheduledWork();
            expect(getTranslationState(owner)).toBe(state);
            expect(owner.querySelector('.fluent-read-bilingual-content')).toBe(wrapper);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        }
    });

    it.each([
        {label: "0ms", delayMs: 0},
        {label: "120ms", delayMs: 120},
    ] as const)("$label continuous=true 从原文开始时只翻译一次，后续命中保持同一译文", async ({delayMs}) => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="prose">Continuous hover translates this source once.</p>';
        const paragraph = document.querySelector<HTMLElement>("#prose")!;
        const candidate = {element: paragraph, kind: "content" as const, reason: "paragraph"};
        setLayoutBox(paragraph, 620, 96);
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;

        handleTranslation(20, 20, {delayMs, continuous: true});
        if (delayMs > 0) {
            await vi.advanceTimersByTimeAsync(delayMs - 1);
            expect(runtime.requests).not.toHaveBeenCalled();
            expect(getTranslationState(paragraph)).toBeUndefined();
            await vi.advanceTimersByTimeAsync(1);
        }
        await finishScheduledWork();

        const state = getTranslationState(paragraph)!;
        const wrapper = paragraph.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        expect(state.phase).toBe("translated");
        expect(wrapper.isConnected).toBe(true);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        handleTranslation(20, 34, {delayMs, continuous: true});
        await finishScheduledWork();
        expect(getTranslationState(paragraph)).toBe(state);
        expect(paragraph.querySelector(".fluent-read-bilingual-content")).toBe(wrapper);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it("仅悬停双语 owner 的 wrapper 被宿主删除后，continuous=true 立即修复译文且不重新请求", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="hover-only-remount">Repair the missing hover translation in place.</p>';
        const paragraph = document.querySelector<HTMLElement>("#hover-only-remount")!;
        const source = paragraph.textContent!;
        const candidate = {element: paragraph, kind: "content" as const, reason: "paragraph"};
        setLayoutBox(paragraph, 620, 96);
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;

        handleTranslation(20, 20, {delayMs: 0, continuous: true});
        await finishScheduledWork();

        const firstState = getTranslationState(paragraph)!;
        const firstWrapper = paragraph.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        expect(firstState).toMatchObject({phase: "translated", mode: "bilingual", sourceText: source});
        expect(firstWrapper).toBeTruthy();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        // React/Preact 可能保留原 owner，但在 commit 时删除不属于其虚拟树的译文子节点。
        // 连续悬停再次命中该 owner 时，不能只因 WeakMap 里仍是 translated 就提前返回。
        firstWrapper.remove();
        expect(firstWrapper.isConnected).toBe(false);
        expect(getTranslationState(paragraph)).toBe(firstState);

        handleTranslation(20, 34, {delayMs: 0, continuous: true});
        await finishScheduledWork();

        expect(getTranslationState(paragraph)).toMatchObject({
            phase: "translated",
            mode: "bilingual",
            sourceText: source,
        });
        expect(paragraph.querySelectorAll(":scope > .fluent-read-bilingual-content")).toHaveLength(1);
        expect(paragraph.textContent).toContain(`译:${source}`);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it("240Hz 级连续 pointer task 重挂 source-only owner 时始终保留译文", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="hover-hostile">Host rejection must converge.</p>';
        const paragraph = document.querySelector<HTMLElement>("#hover-hostile")!;
        const candidate = {element: paragraph, kind: "content" as const, reason: "paragraph"};
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;

        handleTranslation(20, 20, {continuous: true});
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        for (let rejection = 0; rejection < 8; rejection += 1) {
            paragraph.querySelector(".fluent-read-bilingual-content")?.remove();
            await vi.advanceTimersByTimeAsync(4);
            handleTranslation(20, 20, {continuous: true});
            await finishScheduledWork();
            expect(paragraph.querySelectorAll(".fluent-read-bilingual-content"))
                .toHaveLength(1);
        }
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(getTranslationState(paragraph)?.phase).toBe('translated');
        expect(paragraph.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
    });

    it("纯 hover 请求未决时整块 owner 连续重挂复用同一 provider 请求并只在最新 owner 提交", async () => {
        runtime.config.display = 1;
        const source = "Pending hover translation follows the live owner.";
        document.body.innerHTML = `<p id="pending-hover">${source}</p>`;
        let current = document.querySelector<HTMLElement>("#pending-hover")!;
        setLayoutBox(current, 620, 96);
        runtime.pointCandidate = {element: current, kind: "content", reason: "paragraph"};
        runtime.candidates = [runtime.pointCandidate];
        const provider = deferred<string[]>();
        runtime.requests.mockImplementation(() => provider.promise);

        handleTranslation(20, 20, {delayMs: 0, continuous: true});
        await waitForRequestCount(1);
        expect(current.querySelectorAll('.fluent-read-loading')).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(120);
        expect(current.querySelectorAll('.fluent-read-loading')).toHaveLength(1);

        const previousOwners: HTMLElement[] = [];
        for (let remount = 1; remount <= 2; remount += 1) {
            const removed = current;
            previousOwners.push(removed);
            const replacement = document.createElement('p');
            replacement.id = `pending-hover-${remount}`;
            replacement.textContent = source;
            setLayoutBox(replacement, 620, 96);
            removed.replaceWith(replacement);
            current = replacement;
            runtime.pointCandidate = {element: current, kind: 'content', reason: 'paragraph'};
            runtime.candidates = [runtime.pointCandidate];

            handleTranslation(20, 20, {delayMs: 0, continuous: true});
            await vi.runOnlyPendingTimersAsync();
            await Promise.resolve();
            await Promise.resolve();
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(120);
            expect(current.querySelectorAll('.fluent-read-loading')).toHaveLength(1);
        }

        provider.resolve([`译:${source}`]);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        previousOwners.forEach((owner) => expect(getTranslationState(owner)).toBeUndefined());
        expect(getTranslationState(current)?.phase).toBe('translated');
        expect(current.querySelectorAll('.fluent-read-loading')).toHaveLength(0);
        expect(current.querySelectorAll(':scope > .fluent-read-bilingual-content')).toHaveLength(1);
        expect(current.textContent).toContain(`译:${source}`);
    });

    it("全文会话 A 活跃时显式 hover 配置 B 的译文仍可跨 owner 重挂原子接管", async () => {
        runtime.config.display = 1;
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);

        const source = 'Explicit hover profile survives an unrelated full-page session.';
        const previous = document.createElement('p');
        previous.textContent = source;
        document.body.appendChild(previous);
        setLayoutBox(previous, 620, 96);
        runtime.pointCandidate = {element: previous, kind: 'content', reason: 'paragraph'};
        runtime.candidates = [runtime.pointCandidate];
        const hoverInvocation = {
            continuous: true,
            profileId: 'hover-profile-b',
            service: 'freeTranslation',
            model: 'hover-model-b',
            targetLanguage: 'fr',
            displayMode: 'bilingual' as const,
        };

        handleTranslation(20, 20, hoverInvocation);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(previous.querySelector('.fluent-read-bilingual-content')?.getAttribute('lang')).toBe('fr');

        const replacement = document.createElement('p');
        replacement.textContent = source;
        setLayoutBox(replacement, 620, 96);
        previous.replaceWith(replacement);
        runtime.candidates = [{element: replacement, kind: 'content', reason: 'paragraph'}];
        TestMutationObserver.instances[0]!.emit([{
            type: 'childList', target: document.body,
            addedNodes: [replacement] as unknown as NodeList,
            removedNodes: [previous] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(getTranslationState(previous)).toBeUndefined();
        expect(getTranslationState(replacement)?.phase).toBe('translated');
        expect(replacement.querySelectorAll(':scope > .fluent-read-bilingual-content')).toHaveLength(1);
        expect(replacement.querySelector('.fluent-read-bilingual-content')?.getAttribute('lang')).toBe('fr');
    });

    it("熔断墓碑随目标语言和样式配置换代，新配置可立即重新翻译", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="route-slot">Same configuration slot source.</p>';
        const paragraph = document.querySelector<HTMLElement>('#route-slot')!;
        const candidate = {element: paragraph, kind: 'content' as const, reason: 'paragraph'};
        setLayoutBox(paragraph, 620, 96);
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(paragraph, true);
        await finishScheduledWork();
        const mutationObserver = TestMutationObserver.instances.at(-1)!;
        for (let rejection = 0; rejection < 4; rejection += 1) {
            const wrapper = paragraph.querySelector<HTMLElement>('.fluent-read-bilingual-content')!;
            wrapper.remove();
            mutationObserver.emit([{
                type: 'childList', target: paragraph,
                addedNodes: [] as unknown as NodeList,
                removedNodes: [wrapper] as unknown as NodeList,
            } as unknown as MutationRecord]);
        }
        expect(getTranslationState(paragraph)).toBeUndefined();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        runtime.config.to = 'ja';
        runtime.config.style = 2;
        handleTranslation(20, 20, {continuous: true});
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(getTranslationState(paragraph)?.phase).toBe('translated');
        expect(paragraph.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(runtime.renderOptions.at(-1)).toEqual({targetLanguage: 'ja', style: 2, sourceText: 'Same configuration slot source.', longParagraphLineBreak: false, translationBeforeOriginal: false});
    });

    it("取消已排队的延迟悬浮后，计时器到期也不会晚到翻译", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<article data-testid="tweet"><div id="tweet-text" data-testid="tweetText">Cancelled hover work must stay cancelled.</div></article>';
        const tweetText = document.querySelector<HTMLElement>("#tweet-text")!;
        const candidate = {element: tweetText, kind: "content" as const, reason: "x-post-text", adapterId: "x"};
        setLayoutBox(tweetText, 620, 96);
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;

        handleTranslation(20, 20, {delayMs: 120, continuous: true});
        await vi.advanceTimersByTimeAsync(119);
        cancelPendingHoverTranslation();
        await vi.advanceTimersByTimeAsync(1);
        await finishScheduledWork();

        expect(runtime.requests).not.toHaveBeenCalled();
        expect(getTranslationState(tweetText)).toBeUndefined();
        expect(tweetText.classList.contains("fluent-read-bilingual")).toBe(false);
        expect(tweetText.querySelector(".fluent-read-bilingual-content")).toBeNull();
    });

    it('同一段落内持续移动保留首次停留截止时间，跨段后重新等待', async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="dwell-a">The first paragraph should finish its hover dwell.</p><p id="dwell-b">The second paragraph needs its own hover dwell.</p>';
        const first = document.querySelector<HTMLElement>('#dwell-a')!;
        const second = document.querySelector<HTMLElement>('#dwell-b')!;
        const firstCandidate = {element: first, kind: 'content' as const, reason: 'paragraph'};
        const secondCandidate = {element: second, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [firstCandidate, secondCandidate];
        runtime.pointCandidate = firstCandidate;

        handleTranslation(20, 20, {delayMs: 120, continuous: true});
        await vi.advanceTimersByTimeAsync(40);
        handleTranslation(30, 20, {delayMs: 120, continuous: true});
        await vi.advanceTimersByTimeAsync(40);
        handleTranslation(40, 20, {delayMs: 120, continuous: true});
        await vi.advanceTimersByTimeAsync(39);
        expect(runtime.requests).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(getTranslationState(first)?.phase).toBe('translated');

        runtime.pointCandidate = firstCandidate;
        handleTranslation(20, 20, {delayMs: 120, continuous: true});
        await vi.advanceTimersByTimeAsync(60);
        runtime.pointCandidate = secondCandidate;
        handleTranslation(20, 160, {delayMs: 120, continuous: true});
        await vi.advanceTimersByTimeAsync(119);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(getTranslationState(second)?.phase).toBe('translated');
    });

    it.each(['another-candidate', 'no-candidate'] as const)('停留期间滚动或布局改变为 %s 时不翻译坐标下的新内容', async (next) => {
        document.body.innerHTML = '<p id="dwell-original">The original hover target moves away.</p><p id="dwell-replacement">A different paragraph moves under the old pointer.</p>';
        const original = document.querySelector<HTMLElement>('#dwell-original')!;
        const replacement = document.querySelector<HTMLElement>('#dwell-replacement')!;
        const candidate = {element: original, kind: 'content' as const, reason: 'paragraph'};
        const replacementCandidate = {element: replacement, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [candidate, replacementCandidate];
        runtime.pointCandidate = candidate;

        handleTranslation(20, 20, {delayMs: 120, continuous: true});
        await vi.advanceTimersByTimeAsync(119);
        runtime.pointCandidate = next === 'another-candidate' ? replacementCandidate : null;
        await vi.advanceTimersByTimeAsync(1);

        expect(runtime.requests).not.toHaveBeenCalled();
        expect(getTranslationState(original)).toBeUndefined();
        expect(getTranslationState(replacement)).toBeUndefined();
    });

    it('离开可翻译候选立即撤销旧停留，返回同一段落重新等待', async () => {
        document.body.innerHTML = '<p id="dwell-return">Returning to a paragraph starts another complete hover dwell.</p>';
        const owner = document.querySelector<HTMLElement>('#dwell-return')!;
        const candidate = {element: owner, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;
        handleTranslation(20, 20, {delayMs: 120, continuous: true});
        await vi.advanceTimersByTimeAsync(60);
        runtime.pointCandidate = null;
        handleTranslation(20, 140, {delayMs: 120, continuous: true});
        await vi.advanceTimersByTimeAsync(60);
        runtime.pointCandidate = candidate;
        handleTranslation(20, 20, {delayMs: 120, continuous: true});
        await vi.advanceTimersByTimeAsync(119);
        expect(runtime.requests).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it('同一宿主内视觉文字块或内联段范围变化不能沿用旧停留', async () => {
        document.body.innerHTML = '<div id="dwell-chunks">First source sentence. Second source sentence.<strong>Another inline source.</strong></div>';
        const owner = document.querySelector<HTMLElement>('#dwell-chunks')!;
        const text = owner.firstChild as Text;
        const candidate = {element: owner, kind: 'content' as const, reason: 'visual-text-chunk',
            visualRange: {startContainer: text, startOffset: 0, endContainer: text, endOffset: 22},
            visualSourceText: 'First source sentence.'};
        runtime.pointCandidate = candidate;
        runtime.candidates = [candidate];
        handleTranslation(20, 20, {delayMs: 120, continuous: true});
        await vi.advanceTimersByTimeAsync(119);
        runtime.pointCandidate = {...candidate,
            visualRange: {...candidate.visualRange, startOffset: 23, endOffset: text.length},
            visualSourceText: 'Second source sentence.'};
        await vi.advanceTimersByTimeAsync(1);
        expect(runtime.requests).not.toHaveBeenCalled();

        const inline = {element: owner, kind: 'content' as const, reason: 'generic-inline-run', nodes: [text]};
        runtime.pointCandidate = inline;
        runtime.candidates = [inline];
        handleTranslation(20, 20, {delayMs: 120, continuous: true});
        await vi.advanceTimersByTimeAsync(119);
        runtime.pointCandidate = {...inline, nodes: [text, owner.lastChild!]};
        await vi.advanceTimersByTimeAsync(1);
        expect(runtime.requests).not.toHaveBeenCalled();
    });

    it('同段切换快捷方案重新停留，并保持新方案自己的冻结参数', async () => {
        document.body.innerHTML = '<p id="dwell-profile">Each hover profile starts an independent dwell.</p>';
        const owner = document.querySelector<HTMLElement>('#dwell-profile')!;
        const candidate = {element: owner, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;
        handleTranslation(20, 20, {delayMs: 120, continuous: true,
            profileId: 'first', service: 'freeTranslation', model: 'first-model'});
        await vi.advanceTimersByTimeAsync(60);
        handleTranslation(20, 20, {delayMs: 120, continuous: true,
            profileId: 'second', service: 'google', model: 'second-model', targetLanguage: 'ja'});
        await vi.advanceTimersByTimeAsync(119);
        expect(runtime.requests).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(runtime.requestOptions.at(-1)).toMatchObject({serviceOverride: 'google', modelOverride: 'second-model', targetLanguage: 'ja'});
    });

    it('route reset 撤销尚未启动的悬浮停留，新路由手势仍可翻译', async () => {
        document.body.innerHTML = '<p id="dwell-route">A pending hover gesture belongs to its original route.</p>';
        const owner = document.querySelector<HTMLElement>('#dwell-route')!;
        const candidate = {element: owner, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;
        handleTranslation(20, 20, {delayMs: 120, continuous: true});
        await vi.advanceTimersByTimeAsync(119);
        resetFullPageTranslationRouteState();
        await vi.advanceTimersByTimeAsync(1);
        expect(runtime.requests).not.toHaveBeenCalled();
        expect(getTranslationState(owner)).toBeUndefined();

        handleTranslation(20, 20, {delayMs: 120, continuous: true});
        await vi.advanceTimersByTimeAsync(120);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it("候选自身有布局盒时直接观察候选，不改用内部标签", async () => {
        document.body.innerHTML = '<h1 id="title"><span id="label">Visible heading</span></h1>';
        const title = document.querySelector<HTMLElement>("#title")!;
        const label = document.querySelector<HTMLElement>("#label")!;
        setLayoutBox(title, 320, 48);
        setLayoutBox(label, 200, 28);
        runtime.candidates = [{element: title, kind: "content", reason: "heading"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);

        const observer = TestIntersectionObserver.instances[0]!;
        expect(observer.observe).toHaveBeenCalledWith(title);
        expect(observer.observe).not.toHaveBeenCalledWith(label);
        expect(runtime.requests).not.toHaveBeenCalled();
    });

    it("立即翻译整页模式绕过可见性门禁并处理当前页面到底部", async () => {
        runtime.config.fullPageTranslationMode = "all";
        document.body.innerHTML = [
            '<p id="visible">Visible paragraph</p>',
            '<p id="below-fold">Paragraph near the page bottom</p>',
        ].join("");
        const visible = document.querySelector<HTMLElement>("#visible")!;
        const belowFold = document.querySelector<HTMLElement>("#below-fold")!;
        setLayoutBox(visible, 600, 80);
        setLayoutBox(belowFold, 600, 80);
        runtime.candidates = [
            {element: visible, kind: "content", reason: "paragraph"},
            {element: belowFold, kind: "content", reason: "paragraph"},
        ];

        autoTranslateEnglishPage();
        await finishScheduledWork();
        await finishScheduledWork();

        const observer = TestIntersectionObserver.instances[0]!;
        expect(observer.observe).not.toHaveBeenCalled();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requests).toHaveBeenCalledWith(["Visible paragraph"]);
        expect(runtime.requests).toHaveBeenCalledWith(["Paragraph near the page bottom"]);
        expect(singleTranslationText(visible)).toBe("译:Visible paragraph");
        expect(singleTranslationText(belowFold)).toBe("译:Paragraph near the page bottom");
    });

    it('默认关闭免滚动预翻译，离屏候选等待进入视口附近', async () => {
        runtime.config.eagerTranslationCharacters = DEFAULT_EAGER_TRANSLATION_CHARACTERS;
        expect(runtime.config.eagerTranslationCharacters).toBe(0);
        document.body.innerHTML = '<p id="offscreen">An offscreen paragraph must wait for reading progress.</p>';
        const element = document.querySelector<HTMLElement>('#offscreen')!;
        setLayoutBox(element, 600, 80);
        setViewportRect(element, 8000);
        runtime.candidates = [{element, kind: 'content', reason: 'paragraph'}];
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();
        const observer = TestIntersectionObserver.instances[0]!;
        expect(observer.observed.has(element)).toBe(true);
        observer.emit(element, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it('自定义预翻译预算耗尽后，剩余候选和动态新增内容等待进入视口附近', async () => {
        runtime.config.eagerTranslationCharacters = 4999;
        document.body.innerHTML = Array.from({length: 10}, (_, index) =>
            `<p id="budget-${index}">${`${index}: ${'Readable English paragraph. '.repeat(40)}`.slice(0, 1000)}</p>`,
        ).join('');
        const candidates = Array.from(document.querySelectorAll<HTMLElement>('p'));
        candidates.forEach((element, index) => {
            setLayoutBox(element, 600, 80);
            setViewportRect(element, index * 1000);
        });
        runtime.candidates = candidates.map((element) => ({element, kind: 'content', reason: 'paragraph'}));

        autoTranslateEnglishPage();
        await finishScheduledWork();
        const observer = TestIntersectionObserver.instances[0]!;
        // 每个完整段落 1000 字符，最后一段可用完剩余额度，之后必须等待 IO。
        expect(runtime.requests).toHaveBeenCalledTimes(5);
        expect(observer.observed).toEqual(new Set(candidates.slice(5)));
        expect(singleTranslationText(candidates[9]!)).toBe('');

        const added = document.createElement('p');
        added.textContent = 'Newly loaded content must not reopen the exhausted eager budget.';
        setLayoutBox(added, 600, 80);
        setViewportRect(added, 11000);
        document.body.appendChild(added);
        runtime.candidates.push({element: added, kind: 'content', reason: 'paragraph'});
        TestMutationObserver.instances.at(-1)!.emit([{
            type: 'childList', target: document.body, addedNodes: [added], removedNodes: [],
        } as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(observer.observed.has(added)).toBe(true);
        expect(runtime.requests).toHaveBeenCalledTimes(5);

        observer.emit(candidates[9]!, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(6);
        expect(singleTranslationText(candidates[9]!)).toContain('译:9:');
    });

    it('滚动期间优先翻译新可见候选，离开预取区的旧候选等待再次进入', async () => {
        runtime.config.maxConcurrentTranslations = 1;
        document.body.innerHTML = [
            '<p id="first">The first paragraph is already being translated.</p>',
            '<p id="old">An older queued paragraph remains far above the new viewport.</p>',
            '<p id="jumped">The paragraph revealed by the user scroll should go next.</p>',
        ].join('');
        const first = document.querySelector<HTMLElement>('#first')!;
        const old = document.querySelector<HTMLElement>('#old')!;
        const jumped = document.querySelector<HTMLElement>('#jumped')!;
        const moveFirst = setViewportRect(first, 100);
        const moveOld = setViewportRect(old, 900);
        const moveJumped = setViewportRect(jumped, 1_600);
        [first, old, jumped].forEach((candidate) => setLayoutBox(candidate, 600, 80));
        runtime.candidates = [first, old, jumped].map((element) => ({
            element,
            kind: 'content' as const,
            reason: 'paragraph',
        }));

        const firstRequest = deferred<string[]>();
        const jumpedRequest = deferred<string[]>();
        const oldRequest = deferred<string[]>();
        runtime.requests
            .mockImplementationOnce(() => firstRequest.promise)
            .mockImplementationOnce(() => jumpedRequest.promise)
            .mockImplementationOnce(() => oldRequest.promise);

        Object.defineProperty(window, 'innerHeight', {configurable: true, value: 600});
        Object.defineProperty(window, 'scrollY', {configurable: true, writable: true, value: 0});
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const observer = TestIntersectionObserver.instances[0]!;
        await waitForObservedCandidateCount(observer, 3);
        observer.emit(first, true);
        observer.emit(old, true);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        moveFirst(-700);
        moveOld(-1_400);
        moveJumped(100);
        window.scrollY = 1_000;
        document.dispatchEvent(new window.Event('scroll'));
        observer.emit(first, false);
        observer.emit(old, false);
        observer.emit(jumped, true);
        firstRequest.resolve(['译:The first paragraph is already being translated.']);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(runtime.cancelQueue).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(220);
        await Promise.resolve();
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requests).toHaveBeenNthCalledWith(2, [
            'The paragraph revealed by the user scroll should go next.',
        ]);

        jumpedRequest.resolve(['译:The paragraph revealed by the user scroll should go next.']);
        await finishScheduledWork();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(singleTranslationText(old)).toBe('');
        expect(observer.observed.has(old)).toBe(true);
        expect(runtime.cancelQueue).not.toHaveBeenCalled();

        // 上滑重新读到旧段落时仍可唤醒，不丢失候选，也不会重复请求已完成的段落。
        moveOld(100);
        window.scrollY = 0;
        document.dispatchEvent(new window.Event('scroll'));
        observer.emit(old, true);
        await vi.advanceTimersByTimeAsync(119);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(2);
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(3);
        expect(runtime.requests).toHaveBeenNthCalledWith(3, [
            'An older queued paragraph remains far above the new viewport.',
        ]);
        oldRequest.resolve(['译:An older queued paragraph remains far above the new viewport.']);
        await finishScheduledWork();
    });

    it("立即翻译整页按任务调度配置限制候选并发，释放槽位后才启动下一项", async () => {
        runtime.config.fullPageTranslationMode = "all";
        runtime.config.maxConcurrentTranslations = 2;
        document.body.innerHTML = ["One", "Two", "Three", "Four"]
            .map((label, index) => `<p id="all-candidate-${index}">${label}</p>`)
            .join("");
        const candidates = Array.from(document.querySelectorAll<HTMLElement>("p"));
        candidates.forEach((candidate) => setLayoutBox(candidate, 400, 40));
        runtime.candidates = candidates.map((element) => ({
            element,
            kind: "content" as const,
            reason: "paragraph",
        }));
        const requests = candidates.map(() => deferred<string[]>());
        let nextRequest = 0;
        runtime.requests.mockImplementation(() => requests[nextRequest++]!.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(51);
        await waitForRequestCount(2);

        requests[0]!.resolve(["译:One"]);
        await waitForRequestCount(3);

        requests[1]!.resolve(["译:Two"]);
        requests[2]!.resolve(["译:Three"]);
        requests[3]!.resolve(["译:Four"]);
        await finishScheduledWork();
        expect(candidates.map(singleTranslationText)).toEqual([
            "译:One", "译:Two", "译:Three", "译:Four",
        ]);
    });

    it("恢复整页翻译会清空未启动项，且在途结果不会重新写回页面", async () => {
        runtime.config.fullPageTranslationMode = "all";
        document.body.innerHTML = ["One", "Two", "Three", "Four"]
            .map((label, index) => `<p id="restore-candidate-${index}">${label}</p>`)
            .join("");
        const candidates = Array.from(document.querySelectorAll<HTMLElement>("p"));
        candidates.forEach((candidate) => setLayoutBox(candidate, 400, 40));
        runtime.candidates = candidates.map((element) => ({
            element,
            kind: "content" as const,
            reason: "paragraph",
        }));
        const requests = candidates.slice(0, 3).map(() => deferred<string[]>());
        let nextRequest = 0;
        runtime.requests.mockImplementation(() => requests[nextRequest++]!.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(51);
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(3);

        restoreOriginalContent();
        requests[0]!.resolve(["旧译:One"]);
        requests[1]!.resolve(["旧译:Two"]);
        requests[2]!.resolve(["旧译:Three"]);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(3);
        expect(candidates.map((candidate) => candidate.textContent)).toEqual(["One", "Two", "Three", "Four"]);
        expect(document.querySelectorAll('[data-fr-translation-owned="true"]')).toHaveLength(0);
    });

    it("运行中的会话保留启动时模式，修改配置只影响下一次全文翻译", async () => {
        document.body.innerHTML = '<p id="prose">Mode changes apply to the next session.</p>';
        const paragraph = document.querySelector<HTMLElement>("#prose")!;
        setLayoutBox(paragraph, 600, 80);
        runtime.candidates = [{element: paragraph, kind: "content", reason: "paragraph"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        expect(TestIntersectionObserver.instances[0]!.observe).toHaveBeenCalledWith(paragraph);

        runtime.config.fullPageTranslationMode = "all";
        await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();

        restoreOriginalContent();
        autoTranslateEnglishPage();
        await finishScheduledWork();
        await finishScheduledWork();

        expect(TestIntersectionObserver.instances[1]!.observe).not.toHaveBeenCalled();
        expect(runtime.requests).toHaveBeenCalledWith(["Mode changes apply to the next session."]);
        expect(singleTranslationText(paragraph)).toBe("译:Mode changes apply to the next session.");
    });

    it("全文会话冻结请求配置与样式，显示模式热更新复用已有译文且不改变语言", async () => {
        runtime.config.enableAIContext = true;
        runtime.config.modelThinking.microsoft = {'microsoft-default': true};
        runtime.config.display = 1;
        runtime.config.style = 2;
        document.body.innerHTML = [
            '<p id="first">First paragraph uses the session snapshot.</p>',
            '<p id="second">Later paragraph must use the same snapshot.</p>',
        ].join('');
        const first = document.querySelector<HTMLElement>('#first')!;
        const second = document.querySelector<HTMLElement>('#second')!;
        [first, second].forEach((element) => setLayoutBox(element, 600, 80));
        runtime.candidates = [first, second].map((element) => ({
            element,
            kind: 'content' as const,
            reason: 'paragraph',
        }));
        const firstRequest = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => firstRequest.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const observer = TestIntersectionObserver.instances[0]!;
        observer.emit(first, true);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        // 模拟 options 在首个请求尚未返回时同步了另一套翻译配置。
        runtime.config.service = 'freeTranslation';
        runtime.config.model.freeTranslation = 'new-model';
        runtime.config.modelThinking.microsoft['microsoft-default'] = false;
        runtime.config.from = 'zh';
        runtime.config.to = 'ja';
        runtime.config.useCache = false;
        runtime.config.enableAIContext = false;
        runtime.config.display = 0;
        runtime.config.style = 4;
        firstRequest.resolve(['译:First paragraph uses the session snapshot.']);
        await finishScheduledWork();

        observer.emit(second, true);
        await finishScheduledWork();

        expect(runtime.requestOptions).toHaveLength(2);
        runtime.requestOptions.forEach((options) => expect(options).toMatchObject({
            serviceOverride: 'microsoft',
            modelOverride: 'microsoft-default',
            thinkingOverride: true,
            sourceLanguage: 'en',
            targetLanguage: 'zh',
            useCache: true,
            enableAIContext: true,
        }));
        expect(runtime.renderOptions).toEqual([
            {targetLanguage: 'zh', style: 2, sourceText: 'First paragraph uses the session snapshot.', longParagraphLineBreak: false, translationBeforeOriginal: false},
            {targetLanguage: 'zh', style: 2, sourceText: 'Later paragraph must use the same snapshot.', longParagraphLineBreak: false, translationBeforeOriginal: false},
        ]);
        expect(first.querySelector('.fluent-read-single-slot')?.getAttribute('lang')).toBe('zh');
        expect(second.querySelector('.fluent-read-single-slot')?.getAttribute('lang')).toBe('zh');
        expect(getTranslationState(first)?.mode).toBe('single');
        expect(getTranslationState(second)?.mode).toBe('single');
    });

    it("立即翻译整页模式也会直接处理会话中动态追加的内容", async () => {
        runtime.config.fullPageTranslationMode = "all";
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);

        const paragraph = document.createElement("p");
        paragraph.textContent = "A paragraph appended by infinite scroll";
        setLayoutBox(paragraph, 600, 80);
        document.body.appendChild(paragraph);
        runtime.candidates = [{element: paragraph, kind: "content", reason: "paragraph"}];
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "childList",
            target: document.body,
            addedNodes: [paragraph] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);

        await finishScheduledWork();
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledWith(["A paragraph appended by infinite scroll"]);
        expect(singleTranslationText(paragraph)).toBe("译:A paragraph appended by infinite scroll");
        expect(TestIntersectionObserver.instances[0]!.observe).not.toHaveBeenCalled();
    });

    it("观察 display:contents H1 的首个真实布局后代，并在完成后解除该锚点", async () => {
        document.body.innerHTML = '<h1 id="title"><span id="label">Pull request title</span></h1>';
        const title = document.querySelector<HTMLElement>("#title")!;
        const label = document.querySelector<HTMLElement>("#label")!;
        setLayoutBox(title, 0, 0);
        setLayoutBox(label, 240, 36);
        runtime.candidates = [{element: title, kind: "content", reason: "heading"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);

        const observer = TestIntersectionObserver.instances[0]!;
        expect(observer.observe).toHaveBeenCalledWith(label);
        expect(observer.observe).not.toHaveBeenCalledWith(title);
        expect(runtime.requests).not.toHaveBeenCalled();

        observer.emit(label, true);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledWith(["Pull request title"]);
        expect(singleTranslationText(title)).toBe("译:Pull request title");
        expect(observer.unobserve).toHaveBeenCalledWith(label);
    });

    it("hydration 替换 display:contents 后代后刷新同候选 anchor，旧 IO 不会丢失或重复调度", async () => {
        document.body.innerHTML = '<h1 id="title"><span id="label-a">Hydrating title</span></h1>';
        const title = document.querySelector<HTMLElement>("#title")!;
        const labelA = document.querySelector<HTMLElement>("#label-a")!;
        setLayoutBox(title, 0, 0);
        setLayoutBox(labelA, 220, 36);
        runtime.candidates = [{element: title, kind: "content", reason: "heading"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);

        const observer = TestIntersectionObserver.instances[0]!;
        expect(observer.observe).toHaveBeenCalledWith(labelA);

        const labelB = document.createElement("span");
        labelB.id = "label-b";
        labelB.textContent = "Hydrated title";
        setLayoutBox(labelB, 240, 40);
        labelA.replaceWith(labelB);
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "childList",
            target: title,
            addedNodes: [labelB] as unknown as NodeList,
            removedNodes: [labelA] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await vi.advanceTimersByTimeAsync(50);

        expect(observer.unobserve).toHaveBeenCalledWith(labelA);
        expect(observer.observe).toHaveBeenCalledWith(labelB);
        expect(runtime.requests).not.toHaveBeenCalled();

        // 脱离文档目标的已排队回调无害；只有新的实时锚点能让稳定 H1 key 通过可见性门禁。
        observer.emit(labelA, true);
        await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();

        const request = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => request.promise);
        observer.emit(labelB, true);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        // 第一 generation 在途时再次收到 IO 通知，不得新建 provider 调用或取代该 generation。
        observer.emit(labelB, true);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        request.resolve(["译:Hydrated title"]);
        await finishScheduledWork();
        expect(singleTranslationText(title)).toBe("译:Hydrated title");
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it("X 多段原文以同源新节点 replaceChildren 时，mutation callback 内原子保住双语译文", async () => {
        runtime.config.display = 1;
        const firstLine = "Astra's browser agent is gonna be wild.";
        const secondLine = "OpenAI finally shipping something that is not just a chat wrapper.";
        document.body.innerHTML = `
            <article data-testid="tweet">
                <div id="multi-line-tweet" data-testid="tweetText"><span>${firstLine}</span><br><br><span>${secondLine}</span></div>
            </article>
        `;
        const tweet = document.querySelector<HTMLElement>("#multi-line-tweet")!;
        const source = `${firstLine}${secondLine}`;
        setLayoutBox(tweet, 620, 128);
        runtime.candidates = [{element: tweet, kind: "content", reason: "x-post-text", adapterId: "x"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const observer = TestIntersectionObserver.instances[0]!;
        observer.emit(tweet, true);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        const firstState = getTranslationState(tweet)!;
        const previousChildren = Array.from(tweet.childNodes);
        const previousSourceNodes = [...(firstState.sourceTextNodes ?? [])];
        const previousWrapper = tweet.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        const previousTranslation = previousWrapper.textContent;
        expect(firstState).toMatchObject({phase: "translated", mode: "bilingual", sourceText: source});
        expect(previousSourceNodes).toHaveLength(2);
        expect(previousWrapper).toBeTruthy();

        // 模拟 React 按虚拟树重建两段原文：语义完全相同，Text 身份全换，
        // 但虚拟树不包含 FluentRead wrapper。回调结束后不应出现原文窗口期。
        const replacementFirst = document.createElement("span");
        replacementFirst.textContent = firstLine;
        const firstBreak = document.createElement("br");
        const secondBreak = document.createElement("br");
        const replacementSecond = document.createElement("span");
        replacementSecond.textContent = secondLine;
        const replacementChildren = [replacementFirst, firstBreak, secondBreak, replacementSecond];
        tweet.replaceChildren(...replacementChildren);
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "childList",
            target: tweet,
            addedNodes: replacementChildren as unknown as NodeList,
            removedNodes: previousChildren as unknown as NodeList,
        } as unknown as MutationRecord]);

        const currentState = getTranslationState(tweet);
        expect(previousSourceNodes.every((node) => !node.isConnected)).toBe(true);
        // 同 owner 修复直接重挂可信 wrapper，保留译文 DOM identity。
        expect(previousWrapper.isConnected).toBe(true);
        expect(currentState).toMatchObject({phase: "translated", mode: "bilingual", sourceText: source});
        expect(currentState?.sourceTextNodes).toHaveLength(2);
        expect(currentState?.sourceTextNodes?.every((node, index) =>
            node !== previousSourceNodes[index] && node.isConnected)).toBe(true);
        expect(Array.from(tweet.children).filter((child) =>
            child.matches('.fluent-read-bilingual-content[data-fr-translation-owned="true"]')),
        ).toHaveLength(1);
        expect(previousWrapper.textContent).toBe(previousTranslation);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        // dirty-root 的 50ms 期限到达后仍应稳定；测试故意不补发 IO。
        await vi.advanceTimersByTimeAsync(50);
        expect(getTranslationState(tweet)?.phase).toBe("translated");
        expect(tweet.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it("X 双语 wrapper 仍在时，等价替换原文 Text 身份不得重启或删除译文", async () => {
        runtime.config.display = 1;
        const firstLine = "The first source span stays equivalent.";
        const secondLine = "The second source span stays equivalent too.";
        document.body.innerHTML = `
            <article data-testid="tweet">
                <div id="text-identity-tweet" data-testid="tweetText"><span id="first-source-span">${firstLine}</span><br><br><span>${secondLine}</span></div>
            </article>
        `;
        const tweet = document.querySelector<HTMLElement>("#text-identity-tweet")!;
        const firstSpan = document.querySelector<HTMLElement>("#first-source-span")!;
        const source = `${firstLine}${secondLine}`;
        setLayoutBox(tweet, 620, 128);
        runtime.candidates = [{element: tweet, kind: "content", reason: "x-post-text", adapterId: "x"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const observer = TestIntersectionObserver.instances[0]!;
        observer.emit(tweet, true);
        await finishScheduledWork();

        const firstState = getTranslationState(tweet)!;
        const previousText = firstSpan.firstChild as Text;
        const wrapper = tweet.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        expect(firstState.sourceTextNodes).toHaveLength(2);
        expect(wrapper).toBeTruthy();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        const replacementText = document.createTextNode(firstLine);
        firstSpan.replaceChildren(replacementText);
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "childList",
            target: firstSpan,
            addedNodes: [replacementText] as unknown as NodeList,
            removedNodes: [previousText] as unknown as NodeList,
        } as unknown as MutationRecord]);

        const currentState = getTranslationState(tweet);
        expect(previousText.isConnected).toBe(false);
        expect(replacementText.isConnected).toBe(true);
        expect(wrapper.isConnected).toBe(true);
        expect(tweet.querySelector(".fluent-read-bilingual-content")).toBe(wrapper);
        expect(currentState).toMatchObject({phase: "translated", mode: "bilingual", sourceText: source});
        expect(currentState?.sourceTextNodes?.[0]).toBe(replacementText);
        expect(tweet.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(50);
        expect(tweet.querySelector(".fluent-read-bilingual-content")).toBe(wrapper);
        expect(getTranslationState(tweet)?.phase).toBe("translated");
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it("整个 X tweetText 被同源 source-only React 重挂时，callback 内转移状态与译文且无 IO 依赖", async () => {
        runtime.config.display = 1;
        const source = "A remounted reply must never paint as source-only.";
        document.body.innerHTML = `
            <article id="remount-row" data-testid="tweet">
                <div id="remounted-tweet" data-testid="tweetText">${source}</div>
            </article>
        `;
        const row = document.querySelector<HTMLElement>("#remount-row")!;
        const firstTweet = document.querySelector<HTMLElement>("#remounted-tweet")!;
        setLayoutBox(firstTweet, 620, 96);
        runtime.candidates = [{element: firstTweet, kind: "content", reason: "x-post-text", adapterId: "x"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const observer = TestIntersectionObserver.instances[0]!;
        observer.emit(firstTweet, true);
        await finishScheduledWork();

        const firstSource = firstTweet.firstChild as Text;
        const firstWrapper = firstTweet.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        expect(getTranslationState(firstTweet)?.phase).toBe("translated");
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        const replacement = document.createElement("div");
        replacement.id = "remounted-tweet";
        replacement.setAttribute("data-testid", "tweetText");
        const replacementSource = document.createTextNode(source);
        replacement.appendChild(replacementSource);
        setLayoutBox(replacement, 620, 96);
        firstTweet.replaceWith(replacement);
        runtime.candidates = [{element: replacement, kind: "content", reason: "x-post-text", adapterId: "x"}];
        TestMutationObserver.instances.at(-1)!.emit([
            {
                type: "childList",
                target: row,
                addedNodes: [] as unknown as NodeList,
                removedNodes: [firstTweet] as unknown as NodeList,
            } as unknown as MutationRecord,
            {
                type: "childList",
                target: row,
                addedNodes: [replacement] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            } as unknown as MutationRecord,
        ]);

        expect(firstTweet.isConnected).toBe(false);
        expect(firstSource.isConnected).toBe(false);
        expect(firstWrapper.isConnected).toBe(false);
        expect(replacement.firstChild).toBe(replacementSource);
        expect(getTranslationState(firstTweet)).toBeUndefined();
        expect(getTranslationState(replacement)).toMatchObject({
            phase: "translated",
            mode: "bilingual",
            sourceText: source,
        });
        expect(replacement.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
        expect(replacement.textContent).toContain(`译:${source}`);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(50);
        expect(getTranslationState(replacement)?.phase).toBe("translated");
        expect(replacement.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it('已提交的整批候选重新发现时不重复提取原文，后续来源变化仍会翻译', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<main>' + Array.from({length: 20}, (_, index) =>
            `<p>Committed paragraph ${index} remains readable.</p>`).join('') + '</main>';
        const paragraphs = [...document.querySelectorAll<HTMLElement>('p')];
        paragraphs.forEach(paragraph => setLayoutBox(paragraph, 600, 80));
        runtime.candidates = paragraphs.map(element => ({element, kind: 'content', reason: 'paragraph'}));
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const initialRequests = runtime.requests.mock.calls.length;
        expect(initialRequests).toBe(20);
        const wrappers = paragraphs.map(paragraph => paragraph.querySelector('.fluent-read-bilingual-content'));
        runtime.sourceReads.mockClear();
        TestMutationObserver.instances.at(-1)!.emit([{
            type: 'childList', target: document.querySelector('main')!,
            addedNodes: [], removedNodes: [],
        } as unknown as MutationRecord]);
        await vi.advanceTimersByTimeAsync(100);
        expect(runtime.sourceReads).not.toHaveBeenCalled();
        expect(runtime.requests).toHaveBeenCalledTimes(initialRequests);
        paragraphs.forEach((paragraph, index) =>
            expect(paragraph.querySelector('.fluent-read-bilingual-content')).toBe(wrappers[index]));

        const changedSource = paragraphs[0]!.firstChild as Text;
        changedSource.data = 'The host has published a different paragraph.';
        TestMutationObserver.instances.at(-1)!.emit([{
            type: 'characterData', target: changedSource, addedNodes: [], removedNodes: [],
        } as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(initialRequests + 1);
        expect(paragraphs[0]!.querySelector('.fluent-read-bilingual-content')?.textContent)
            .toBe('译:The host has published a different paragraph.');
    });

    it("宿主把 remove/add 拆记录并连续拒绝整块 wrapper 时，三次后稳定降级且不重译", async () => {
        runtime.config.display = 1;
        const source = "A hostile owner remount must stay bounded.";
        document.body.innerHTML = `<article id="hostile-row"><div data-testid="tweetText">${source}</div></article>`;
        const row = document.querySelector<HTMLElement>("#hostile-row")!;
        let current = row.querySelector<HTMLElement>('[data-testid="tweetText"]')!;
        setLayoutBox(current, 620, 96);
        runtime.candidates = [{element: current, kind: "content", reason: "x-post-text", adapterId: "x"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const intersectionObserver = TestIntersectionObserver.instances[0]!;
        const mutationObserver = TestMutationObserver.instances.at(-1)!;
        intersectionObserver.emit(current, true);
        await finishScheduledWork();
        runtime.pointCandidate = runtime.candidates[0]!;
        handleTranslation(20, 20, {continuous: true});
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        for (let remount = 0; remount < 4; remount += 1) {
            const previous = current;
            current = document.createElement('div');
            current.setAttribute('data-testid', 'tweetText');
            current.textContent = source;
            setLayoutBox(current, 620, 96);
            previous.replaceWith(current);
            runtime.candidates = [{element: current, kind: "content", reason: "x-post-text", adapterId: "x"}];
            mutationObserver.emit([
                {
                    type: 'childList',
                    target: row,
                    addedNodes: [] as unknown as NodeList,
                    removedNodes: [previous] as unknown as NodeList,
                } as unknown as MutationRecord,
                {
                    type: 'childList',
                    target: row,
                    addedNodes: [current] as unknown as NodeList,
                    removedNodes: [] as unknown as NodeList,
                } as unknown as MutationRecord,
            ]);

            if (remount < 3) {
                expect(getTranslationState(current)?.phase).toBe('translated');
                expect(current.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
            } else {
                expect(getTranslationState(current)).toBeUndefined();
                expect(current.querySelector('.fluent-read-bilingual-content')).toBeNull();
            }
        }

        // 第四次已对这个稳定父边界记录降级墓碑；后续 dirty-root/IO 不得再写 DOM 或调 provider。
        await vi.advanceTimersByTimeAsync(50);
        intersectionObserver.emit(current, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(getTranslationState(current)).toBeUndefined();
        expect(current.textContent).toBe(source);

        // SPA 换页必须同时换代当前全文会话的墓碑；新路由可重新拥有同一位置。
        runtime.pointCandidate = runtime.candidates[0]!;
        resetFullPageTranslationRouteState();
        handleTranslation(20, 20, {continuous: true});
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(getTranslationState(current)?.phase).toBe('translated');
        expect(current.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
    });

    it("删除 wrapper 的同时把原 Text 换到新 href，必须拒绝旧工件并用缓存重建", async () => {
        runtime.config.display = 1;
        const source = "Follow the stable link.";
        document.body.innerHTML = `<p id="linked-owner"><a href="/before">${source}</a></p>`;
        const owner = document.querySelector<HTMLElement>('#linked-owner')!;
        const before = owner.querySelector<HTMLAnchorElement>('a')!;
        const sourceText = before.firstChild as Text;
        setLayoutBox(owner, 620, 96);
        runtime.candidates = [{element: owner, kind: 'content', reason: 'linked-prose'}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const intersectionObserver = TestIntersectionObserver.instances[0]!;
        intersectionObserver.emit(owner, true);
        await finishScheduledWork();
        const wrapper = owner.querySelector<HTMLElement>('.fluent-read-bilingual-content')!;
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        wrapper.remove();
        const after = document.createElement('a');
        after.setAttribute('href', '/after');
        after.appendChild(sourceText);
        before.replaceWith(after);
        TestMutationObserver.instances.at(-1)!.emit([
            {
                type: 'childList',
                target: owner,
                addedNodes: [] as unknown as NodeList,
                removedNodes: [wrapper] as unknown as NodeList,
            } as unknown as MutationRecord,
            {
                type: 'childList',
                target: owner,
                addedNodes: [after] as unknown as NodeList,
                removedNodes: [before] as unknown as NodeList,
            } as unknown as MutationRecord,
        ]);

        expect(sourceText.isConnected).toBe(true);
        expect(getTranslationState(owner)).toBeUndefined();
        expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(50);
        expect(intersectionObserver.observed.has(owner)).toBe(true);
        intersectionObserver.emit(owner, true);
        await finishScheduledWork();
        // 文本译文本身可复用会话缓存，但 DOM 必须根据新结构重建；不需要额外 provider IO。
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(getTranslationState(owner)).toMatchObject({phase: 'translated', sourceText: source});
        expect(owner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(owner.querySelector('.fluent-read-bilingual-content')).not.toBe(wrapper);
    });

    it('全文会话中的 continuous hover 修复复用可信会话缓存，不发第二次 provider 请求', async () => {
        runtime.config.display = 1;
        const source = 'Hover repair inside a full-page session reuses its settled result.';
        document.body.innerHTML = `<p id="owner">${source}</p>`;
        const owner = document.querySelector<HTMLElement>('#owner')!;
        const candidate = {element: owner, kind: 'content' as const, reason: 'paragraph'};
        setLayoutBox(owner, 620, 96);
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(owner, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        owner.querySelector<HTMLElement>('.fluent-read-bilingual-content')!.textContent = 'host tamper';
        handleTranslation(20, 20, {continuous: true});
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(getTranslationState(owner)?.phase).toBe('translated');
        expect(owner.querySelectorAll(':scope > .fluent-read-bilingual-content')).toHaveLength(1);
        expect(owner.textContent).toContain(`译:${source}`);
        expect(owner.textContent).not.toContain('host tamper');
    });

    it("双语原文发生真实变化时不复用旧译文，只在新 IO 后请求一次", async () => {
        runtime.config.display = 1;
        const originalSource = "The original timeline reply.";
        const changedSource = "The timeline reply changed for real.";
        document.body.innerHTML = `<article><div id="changed-reply" data-testid="tweetText">${originalSource}</div></article>`;
        const reply = document.querySelector<HTMLElement>("#changed-reply")!;
        setLayoutBox(reply, 620, 96);
        runtime.candidates = [{element: reply, kind: "content", reason: "x-post-text", adapterId: "x"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const observer = TestIntersectionObserver.instances[0]!;
        observer.emit(reply, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        const previousChildren = Array.from(reply.childNodes);
        const changedText = document.createTextNode(changedSource);
        reply.replaceChildren(changedText);
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "childList",
            target: reply,
            addedNodes: [changedText] as unknown as NodeList,
            removedNodes: previousChildren as unknown as NodeList,
        } as unknown as MutationRecord]);

        expect(getTranslationState(reply)).toBeUndefined();
        expect(reply.querySelector(".fluent-read-bilingual-content")).toBeNull();
        expect(reply.textContent).toBe(changedSource);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(50);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(reply.querySelector(".fluent-read-bilingual-content")).toBeNull();

        observer.emit(reply, true);
        await finishScheduledWork();
        // 安静窗口结束后模拟浏览器对重新观察的锚点派发 IO。
        observer.emit(reply, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requests).toHaveBeenLastCalledWith([changedSource]);
        expect(getTranslationState(reply)).toMatchObject({
            phase: "translated",
            mode: "bilingual",
            sourceText: changedSource,
        });
        expect(reply.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
        expect(reply.textContent).toContain(`译:${changedSource}`);
        expect(reply.textContent).not.toContain(`译:${originalSource}`);
    });

    it("宿主连续克隆重挂已翻译 owner 时清理孤儿产物并始终只保留一个直属 wrapper", async () => {
        runtime.config.service = 'ai';
        runtime.config.model.ai = 'ai-model';
        runtime.config.enableAIContext = true;
        runtime.config.display = 1;
        const source = "The same paragraph survives a layout remount.";
        document.body.innerHTML = `<p id="prose">${source}</p>`;
        const firstParagraph = document.querySelector<HTMLElement>("#prose")!;
        setLayoutBox(firstParagraph, 620, 90);
        runtime.candidates = [{element: firstParagraph, kind: "content", reason: "paragraph"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const observer = TestIntersectionObserver.instances[0]!;
        observer.emit(firstParagraph, true);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        const firstWrapper = firstParagraph.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        expect(firstWrapper).toBeTruthy();
        expect(firstParagraph.classList.contains("fluent-read-bilingual")).toBe(false);

        let current = firstParagraph;
        for (let remount = 1; remount <= 2; remount += 1) {
            // React/Vue cloneNode(true) 会同时复制 FluentRead class 和已渲染 wrapper，
            // 但 WeakMap 状态仍只属于已经脱离文档的旧 owner。
            const replacement = current.cloneNode(true) as HTMLElement;
            replacement.id = `prose-remounted-${remount}`;
            setLayoutBox(replacement, 620, 90);
            const removed = current;
            removed.replaceWith(replacement);
            runtime.candidates = [{element: replacement, kind: "content", reason: "paragraph"}];
            TestMutationObserver.instances.at(-1)!.emit([{
                type: "childList",
                target: document.body,
                addedNodes: [replacement] as unknown as NodeList,
                removedNodes: [removed] as unknown as NodeList,
            } as unknown as MutationRecord]);
            await vi.advanceTimersByTimeAsync(50);

            observer.emit(replacement, true);
            await finishScheduledWork();

            const directWrappers = Array.from(replacement.children).filter((child) =>
                child.matches('.fluent-read-bilingual-content[data-fr-translation-owned="true"]'));
            expect(removed.isConnected).toBe(false);
            expect(directWrappers).toHaveLength(1);
            expect(replacement.textContent).toContain(`译:${source}`);
            expect(replacement.classList.contains("fluent-read-bilingual")).toBe(false);
            current = replacement;
        }

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(firstParagraph.isConnected).toBe(false);
        restoreOriginalContent();
        expect(current.querySelector(".fluent-read-bilingual-content")).toBeNull();
        expect(current.classList.contains("fluent-read-bilingual")).toBe(false);
        expect(current.textContent).toBe(source);
    });

    it("provider 未决时连续克隆重挂只保留一个 loading，并由最新 owner 提交一次结果", async () => {
        runtime.config.service = 'ai';
        runtime.config.model.ai = 'ai-model';
        runtime.config.enableAIContext = true;
        runtime.config.display = 1;
        const source = "The pending paragraph survives repeated framework remounts.";
        document.body.innerHTML = `<p id="pending-prose">${source}</p>`;
        const firstParagraph = document.querySelector<HTMLElement>("#pending-prose")!;
        setLayoutBox(firstParagraph, 620, 90);
        runtime.candidates = [{element: firstParagraph, kind: "content", reason: "paragraph"}];
        const provider = deferred<string[]>();
        runtime.requests.mockImplementation(() => provider.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const observer = TestIntersectionObserver.instances[0]!;
        observer.emit(firstParagraph, true);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(180); // 慢请求才挂载段内 loading。
        expect(firstParagraph.querySelectorAll('.fluent-read-loading')).toHaveLength(1);

        let current = firstParagraph;
        for (let remount = 1; remount <= 2; remount += 1) {
            const replacement = current.cloneNode(true) as HTMLElement;
            replacement.id = `pending-prose-remounted-${remount}`;
            setLayoutBox(replacement, 620, 90);
            const removed = current;
            removed.replaceWith(replacement);
            runtime.candidates = [{element: replacement, kind: "content", reason: "paragraph"}];
            TestMutationObserver.instances.at(-1)!.emit([{
                type: "childList",
                target: document.body,
                addedNodes: [replacement] as unknown as NodeList,
                removedNodes: [removed] as unknown as NodeList,
            } as unknown as MutationRecord]);
            await vi.advanceTimersByTimeAsync(50);
            observer.emit(replacement, true);
            await vi.advanceTimersByTimeAsync(1);
            await Promise.resolve();
            await Promise.resolve();

            await vi.advanceTimersByTimeAsync(180);
            const directLoading = Array.from(replacement.children).filter((child) =>
                child.matches('.fluent-read-loading[data-fr-translation-owned="true"]'));
            expect(removed.isConnected).toBe(false);
            expect(directLoading).toHaveLength(1);
            expect(replacement.querySelector('.fluent-read-bilingual-content')).toBeNull();
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            current = replacement;
        }

        provider.resolve([`译:${source}`]);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(current.querySelectorAll('.fluent-read-loading')).toHaveLength(0);
        expect(Array.from(current.children).filter((child) =>
            child.matches('.fluent-read-bilingual-content[data-fr-translation-owned="true"]')),
        ).toHaveLength(1);
        expect(current.textContent).toContain(`译:${source}`);
    });

    it("仅译文 owner 连续克隆重挂时先解包 light DOM 原文，再恢复为一个可见译文槽", async () => {
        runtime.config.display = 0;
        const source = "Translation-only source survives repeated remounts.";
        document.body.innerHTML = `<p id="single-prose">${source}</p>`;
        const firstParagraph = document.querySelector<HTMLElement>("#single-prose")!;
        setLayoutBox(firstParagraph, 620, 90);
        runtime.candidates = [{element: firstParagraph, kind: "content", reason: "paragraph"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const observer = TestIntersectionObserver.instances[0]!;
        observer.emit(firstParagraph, true);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(firstParagraph.querySelectorAll(".fluent-read-single-slot")).toHaveLength(1);
        expect(singleTranslationText(firstParagraph)).toBe(`译:${source}`);

        let current = firstParagraph;
        for (let remount = 1; remount <= 2; remount += 1) {
            const replacement = current.cloneNode(true) as HTMLElement;
            replacement.id = `single-prose-remounted-${remount}`;
            setLayoutBox(replacement, 620, 90);
            const removed = current;
            removed.replaceWith(replacement);
            runtime.candidates = [{element: replacement, kind: "content", reason: "paragraph"}];
            TestMutationObserver.instances.at(-1)!.emit([{
                type: "childList",
                target: document.body,
                addedNodes: [replacement] as unknown as NodeList,
                removedNodes: [removed] as unknown as NodeList,
            } as unknown as MutationRecord]);
            await vi.advanceTimersByTimeAsync(50);

            // 候选发现前，孤儿 single-slot 已被解包为可重新翻译的宿主原文。
            expect(replacement.querySelector(".fluent-read-single-slot")).toBeNull();
            expect(replacement.textContent).toBe(source);

            observer.emit(replacement, true);
            await finishScheduledWork();

            expect(removed.isConnected).toBe(false);
            expect(replacement.querySelectorAll(".fluent-read-single-slot")).toHaveLength(1);
            expect(singleTranslationText(replacement)).toBe(`译:${source}`);
            expect(replacement.textContent).toBe(source);
            current = replacement;
        }

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        // 恢复可能早于下一轮 50ms discovery；此时克隆仍携带无状态 single-slot，
        // 通用 orphan 清理也必须先解包其中的 light DOM 原文。
        const restoreBeforeDiscovery = current.cloneNode(true) as HTMLElement;
        current.replaceWith(restoreBeforeDiscovery);
        current = restoreBeforeDiscovery;
        restoreOriginalContent();
        expect(current.querySelector(".fluent-read-single-slot")).toBeNull();
        expect(current.textContent).toBe(source);
    });

    it("没有任何布局锚点的 H1 仍直接进入受控翻译队列", async () => {
        document.body.innerHTML = '<h1 id="title">Text-only heading</h1>';
        const title = document.querySelector<HTMLElement>("#title")!;
        setLayoutBox(title, 0, 0);
        runtime.candidates = [{element: title, kind: "content", reason: "heading"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        await finishScheduledWork();

        const observer = TestIntersectionObserver.instances[0]!;
        expect(observer.observe).not.toHaveBeenCalled();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(runtime.requests).toHaveBeenCalledWith(["Text-only heading"]);
        expect(singleTranslationText(title)).toBe("译:Text-only heading");
    });

    it("inFlightCandidates 是唯一并发计数，并在 settle 后释放下一候选", async () => {
        document.body.innerHTML = ["One", "Two", "Three", "Four"]
            .map((label, index) => `<p id="candidate-${index}">${label}</p>`)
            .join("");
        const candidates = Array.from(document.querySelectorAll<HTMLElement>("p"));
        candidates.forEach((candidate) => setLayoutBox(candidate, 400, 40));
        runtime.candidates = candidates.map((element) => ({
            element,
            kind: "content" as const,
            reason: "paragraph",
        }));
        const requests = candidates.map(() => deferred<string[]>());
        let nextRequest = 0;
        runtime.requests.mockImplementation(() => requests[nextRequest++]!.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const observer = TestIntersectionObserver.instances[0]!;
        candidates.forEach((candidate) => observer.emit(candidate, true));
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();

        expect(runtime.requests).toHaveBeenCalledTimes(3);

        requests[0]!.resolve(["译:One"]);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(4);

        requests[1]!.resolve(["译:Two"]);
        requests[2]!.resolve(["译:Three"]);
        requests[3]!.resolve(["译:Four"]);
        await finishScheduledWork();
        expect(candidates.map(singleTranslationText)).toEqual([
            "译:One", "译:Two", "译:Three", "译:Four",
        ]);
    });

    it("全文进度只把预取窗口内的等待候选计入 queued，并保留离屏 remaining", async () => {
        document.body.innerHTML = ["One", "Two", "Three", "Four", "Five"]
            .map((label, index) => `<p id="progress-candidate-${index}">${label}</p>`)
            .join("");
        const candidates = Array.from(document.querySelectorAll<HTMLElement>("p"));
        candidates.forEach((candidate) => setLayoutBox(candidate, 400, 40));
        runtime.candidates = candidates.map((element) => ({
            element,
            kind: "content" as const,
            reason: "paragraph",
        }));
        const requests = candidates.map(() => deferred<string[]>());
        let nextRequest = 0;
        runtime.requests.mockImplementation(() => requests[nextRequest++]!.promise);

        const snapshots: FullPageTranslationProgress[] = [];
        const unsubscribe = subscribeFullPageTranslationProgress((progress) => {
            snapshots.push(progress);
        });
        const expectCurrentProgress = (expected: Pick<
            FullPageTranslationProgress,
            "active" | "running" | "remaining" | "queued" | "offscreen"
        >) => {
            expect(getFullPageTranslationProgress()).toMatchObject(expected);
            expect(snapshots.at(-1)).toMatchObject(expected);
        };

        try {
            autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(50);
            await Promise.resolve();
            const observer = TestIntersectionObserver.instances[0]!;
            await waitForObservedCandidateCount(observer, candidates.length);

            expectCurrentProgress({
                active: true,
                running: 0,
                remaining: 5,
                queued: 0,
                offscreen: 5,
            });

            candidates.slice(0, 4).forEach((candidate) => observer.emit(candidate, true));
            await waitForRequestCount(3);

            expect(runtime.requests).toHaveBeenCalledTimes(3);
            expectCurrentProgress({
                active: true,
                running: 3,
                remaining: 2,
                queued: 1,
                offscreen: 1,
            });

            requests[0]!.resolve(["译:One"]);
            await vi.advanceTimersByTimeAsync(1);
            await Promise.resolve();
            await Promise.resolve();

            expect(runtime.requests).toHaveBeenCalledTimes(4);
            expectCurrentProgress({
                active: true,
                running: 3,
                remaining: 1,
                queued: 0,
                offscreen: 1,
            });

            observer.emit(candidates[4]!, true);
            await vi.advanceTimersByTimeAsync(1);
            await Promise.resolve();

            expect(runtime.requests).toHaveBeenCalledTimes(4);
            expectCurrentProgress({
                active: true,
                running: 3,
                remaining: 1,
                queued: 1,
                offscreen: 0,
            });

            requests[1]!.resolve(["译:Two"]);
            await vi.advanceTimersByTimeAsync(1);
            await Promise.resolve();
            await Promise.resolve();
            expect(runtime.requests).toHaveBeenCalledTimes(5);

            requests[2]!.resolve(["译:Three"]);
            requests[3]!.resolve(["译:Four"]);
            requests[4]!.resolve(["译:Five"]);
            await finishScheduledWork();

            expect(candidates.map(singleTranslationText)).toEqual([
                "译:One", "译:Two", "译:Three", "译:Four", "译:Five",
            ]);
            expectCurrentProgress({
                active: true,
                running: 0,
                remaining: 0,
                queued: 0,
                offscreen: 0,
            });

            restoreOriginalContent();
            expectCurrentProgress({
                active: false,
                running: 0,
                remaining: 0,
                queued: 0,
                offscreen: 0,
            });
        } finally {
            unsubscribe();
        }
    });

    it("立即翻译整页时把所有未启动候选计入 queued，不产生离屏计数", async () => {
        runtime.config.fullPageTranslationMode = "all";
        document.body.innerHTML = ["One", "Two", "Three", "Four", "Five"]
            .map((label, index) => `<p id="all-progress-candidate-${index}">${label}</p>`)
            .join("");
        const candidates = Array.from(document.querySelectorAll<HTMLElement>("p"));
        candidates.forEach((candidate) => setLayoutBox(candidate, 400, 40));
        runtime.candidates = candidates.map((element) => ({
            element,
            kind: "content" as const,
            reason: "paragraph",
        }));
        const requests = candidates.map(() => deferred<string[]>());
        let nextRequest = 0;
        runtime.requests.mockImplementation(() => requests[nextRequest++]!.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(51);
        await waitForRequestCount(3);

        expect(runtime.requests).toHaveBeenCalledTimes(3);
        expect(TestIntersectionObserver.instances[0]!.observe).not.toHaveBeenCalled();
        expect(getFullPageTranslationProgress()).toMatchObject({
            active: true,
            running: 3,
            remaining: 2,
            queued: 2,
            offscreen: 0,
        });

        restoreOriginalContent();
        requests.slice(0, 3).forEach((request, index) => request.resolve([`译:${candidates[index]!.textContent}`]));
        await finishScheduledWork();
        expect(getFullPageTranslationProgress()).toMatchObject({active: false});
    });

    it("不会把扩展生成的布局节点当成候选可见性锚点", async () => {
        document.body.innerHTML = `
            <h1 id="title">
                <span id="owned" data-fr-translation-owned="true">Loading</span>
                <span id="host-label">Host title</span>
            </h1>
        `;
        const title = document.querySelector<HTMLElement>("#title")!;
        const owned = document.querySelector<HTMLElement>("#owned")!;
        const hostLabel = document.querySelector<HTMLElement>("#host-label")!;
        setLayoutBox(title, 0, 0);
        setLayoutBox(owned, 100, 20);
        setLayoutBox(hostLabel, 180, 30);
        runtime.candidates = [{element: title, kind: "content", reason: "heading"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);

        const observer = TestIntersectionObserver.instances[0]!;
        expect(observer.observe).toHaveBeenCalledWith(hostLabel);
        expect(observer.observe).not.toHaveBeenCalledWith(owned);
        expect(runtime.requests).not.toHaveBeenCalled();
    });

    it("替换同 key 候选时解除旧 anchor、切换 owner，并在 stop 后不再调度", async () => {
        document.body.innerHTML = `
            <div id="generic"><h1 id="title"><span id="label">Exact title</span></h1></div>
        `;
        const generic = document.querySelector<HTMLElement>("#generic")!;
        const title = document.querySelector<HTMLElement>("#title")!;
        const label = document.querySelector<HTMLElement>("#label")!;
        setLayoutBox(generic, 640, 120);
        setLayoutBox(title, 0, 0);
        setLayoutBox(label, 220, 36);
        runtime.candidates = [
            {element: generic, nodes: [title], kind: "content", reason: "inline-run"},
            {element: title, kind: "content", reason: "site-title", adapterId: "site"},
        ];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);

        const observer = TestIntersectionObserver.instances[0]!;
        expect(observer.observe).toHaveBeenCalledWith(generic);
        expect(observer.unobserve).toHaveBeenCalledWith(generic);
        expect(observer.observe).toHaveBeenCalledWith(label);
        expect(isFullPageTranslationActive()).toBe(true);

        restoreOriginalContent();
        expect(observer.disconnect).toHaveBeenCalledTimes(1);
        expect(isFullPageTranslationActive()).toBe(false);

        observer.emit(label, true);
        await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();
    });

    it("旧 IntersectionObserver 的排队 callback 不会把新会话候选送入队列", async () => {
        document.body.innerHTML = '<h1 id="title">Shared title across sessions</h1>';
        const title = document.querySelector<HTMLElement>("#title")!;
        setLayoutBox(title, 320, 48);
        runtime.candidates = [{element: title, kind: "content", reason: "heading"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const oldObserver = TestIntersectionObserver.instances[0]!;
        expect(oldObserver.observe).toHaveBeenCalledWith(title);

        restoreOriginalContent();
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const newObserver = TestIntersectionObserver.instances[1]!;
        expect(newObserver.observe).toHaveBeenCalledWith(title);

        // 浏览器事件送达可能与 disconnect() 竞争；即使已排队的旧回调携带新会话再次
        // 观察的目标，它仍属于已销毁会话，不得读取新 map。
        oldObserver.emit(title, true);
        await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();

        newObserver.emit(title, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(runtime.requests).toHaveBeenCalledWith(["Shared title across sessions"]);
    });

    it('全文失败汇总只重试失败并保留成功译文，恢复拒绝旧面板命令', async () => {
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="ok">Successful paragraph</p><p id="fail">Failed paragraph</p>';
        const good = document.querySelector<HTMLElement>('#ok')!;
        const bad = document.querySelector<HTMLElement>('#fail')!;
        runtime.candidates = [good, bad].map(element => ({element, kind: 'content' as const, reason: 'paragraph'}));
        let fail = true;
        runtime.requests.mockImplementation(async origins => {
            if (fail && origins.includes('Failed paragraph')) throw new Error('unavailable');
            return origins.map(text => `译:${text}`);
        });
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const progress = getFullPageTranslationProgress();
        expect(progress).toMatchObject({running: 0, completed: 1, failed: 1});
        const translated = good.querySelector('.fluent-read-bilingual-content');
        expect(translated).not.toBeNull();
        const locate = vi.fn(); Object.defineProperty(bad, 'scrollIntoView', {value: locate});
        expect(runFullPageFailureAction(progress.sessionId, 'locate')).toBe(1);
        expect(locate).toHaveBeenCalledOnce();
        fail = false;
        const previousRequests = runtime.requests.mock.calls.length;
        expect(runFullPageFailureAction(progress.sessionId, 'retry')).toBe(1);
        await finishScheduledWork();
        expect(runtime.requests.mock.calls.slice(previousRequests)).toEqual([[['Failed paragraph']]]);
        expect(good.querySelector('.fluent-read-bilingual-content')).toBe(translated);
        expect(getFullPageTranslationProgress()).toMatchObject({completed: 2, failed: 0, running: 0});
        expect(runFullPageFailureAction(progress.sessionId, 'retry')).toBe(0);
        expect(runFullPageFailureAction(progress.sessionId, 'locate')).toBe(0);
        restoreOriginalContent();
        expect(getFullPageTranslationProgress()).toMatchObject({active: false, completed: 0, failed: 0});
        expect(runFullPageFailureAction(progress.sessionId, 'retry')).toBe(0);
    });

    it('已移除失败段落不会由批量重试重新发请求，恢复后的旧单段回调也不启动任务', async () => {
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<p id="fail">Disconnected failure</p>';
        const paragraph = document.querySelector<HTMLElement>('#fail')!;
        runtime.candidates = [{element: paragraph, kind: 'content', reason: 'paragraph'}];
        runtime.requests.mockRejectedValue(new Error('unavailable'));
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const progress = getFullPageTranslationProgress();
        expect(progress.failed).toBe(1);
        const oldCallback = runtime.retryCallbacks.at(-1)!;
        paragraph.remove();
        expect(runFullPageFailureAction(progress.sessionId, 'retry')).toBe(0);
        expect(runFullPageFailureAction(progress.sessionId, 'locate')).toBe(0);
        const count = runtime.requests.mock.calls.length;
        restoreOriginalContent(); oldCallback();
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(count);
    });

    it("失败 UI 注入的重试回调会按点击时的当前显示模式重新解析候选", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="prose">Retry with the latest display mode.</p>';
        const paragraph = document.querySelector<HTMLElement>("#prose")!;
        runtime.candidates = [{element: paragraph, kind: "content", reason: "paragraph"}];
        runtime.requests.mockRejectedValueOnce(new Error("provider unavailable"));

        translateBilingualFixture(paragraph, false);
        await finishScheduledWork();

        expect(getTranslationState(paragraph)?.phase).toBe("error");
        expect(runtime.retryCallbacks).toHaveLength(1);

        runtime.config.display = 0;
        runtime.retryCallbacks[0]!();
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(getTranslationState(paragraph)).toMatchObject({phase: "translated", mode: "single"});
        expect(paragraph.querySelector(".fluent-read-bilingual-content")).toBeNull();
        expect(singleTranslationText(paragraph)).toBe("译:Retry with the latest display mode.");
    });

    it('纯 hover 失败墓碑在连续移动时不重复请求，只响应明确重试', async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="hover-failure">Do not hammer a failed provider.</p>';
        const paragraph = document.querySelector<HTMLElement>('#hover-failure')!;
        const candidate = {element: paragraph, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;
        runtime.requests.mockRejectedValueOnce(new Error('provider unavailable'));

        handleTranslation(20, 20, {continuous: true});
        await finishScheduledWork();
        expect(getTranslationState(paragraph)?.phase).toBe('error');
        expect(runtime.requests).toHaveBeenCalledOnce();

        for (let movement = 0; movement < 8; movement += 1) {
            handleTranslation(20, 20, {continuous: true});
            await finishScheduledWork();
        }
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.retryCallbacks).toHaveLength(1);

        runtime.retryCallbacks[0]!();
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(getTranslationState(paragraph)?.phase).toBe('translated');
    });

    it("全文失败 owner 克隆重挂只复用错误墓碑，直到用户明确重试", async () => {
        runtime.config.service = 'ai';
        runtime.config.model.ai = 'ai-model';
        runtime.config.enableAIContext = true;
        runtime.config.display = 1;
        const source = "Failed translation survives a framework remount.";
        document.body.innerHTML = `<p id="failed-prose">${source}</p>`;
        const first = document.querySelector<HTMLElement>("#failed-prose")!;
        setLayoutBox(first, 620, 90);
        runtime.candidates = [{element: first, kind: "content", reason: "paragraph"}];
        runtime.requests.mockRejectedValueOnce(new Error("provider unavailable"));

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const observer = TestIntersectionObserver.instances[0]!;
        observer.emit(first, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(getTranslationState(first)?.phase).toBe("error");

        const replacement = first.cloneNode(true) as HTMLElement;
        replacement.id = "failed-prose-remounted";
        setLayoutBox(replacement, 620, 90);
        first.replaceWith(replacement);
        runtime.candidates = [{element: replacement, kind: "content", reason: "paragraph"}];
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "childList",
            target: document.body,
            addedNodes: [replacement] as unknown as NodeList,
            removedNodes: [first] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await vi.advanceTimersByTimeAsync(50);
        observer.emit(replacement, true);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(getTranslationState(replacement)?.phase).toBe("error");
        expect(runtime.retryCallbacks).toHaveLength(2);

        runtime.retryCallbacks.at(-1)!();
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(getTranslationState(replacement)?.phase).toBe("translated");
        expect(replacement.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
    });

    it('快捷方案失败后的重试继续使用原方案快照', async () => {
        document.body.innerHTML = '<p id="profile-retry">Retry with the original quick profile.</p>';
        const paragraph = document.querySelector<HTMLElement>('#profile-retry')!;
        const candidate = {element: paragraph, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;
        runtime.requests.mockRejectedValueOnce(new Error('profile unavailable'));

        handleTranslation(20, 20, {
            profileId: 'hover-retry', service: 'freeTranslation', model: 'profile-model',
            targetLanguage: 'ja', displayMode: 'bilingual',
        });
        await finishScheduledWork();
        runtime.config.service = 'microsoft';
        runtime.config.display = 0;
        runtime.config.to = 'zh';
        runtime.retryCallbacks[0]!();
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requestOptions.at(-1)).toMatchObject({
            serviceOverride: 'freeTranslation', modelOverride: 'profile-model', targetLanguage: 'ja',
        });
        expect(getTranslationState(paragraph)).toMatchObject({phase: 'translated', mode: 'bilingual'});
    });

    it("行内片段首次失败后会从原始候选恢复并完成手动重试", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="prose">Inline retry source <strong>keeps structure</strong>.</p>';
        const paragraph = document.querySelector<HTMLElement>("#prose")!;
        const inlineSource = paragraph.firstChild as Text;
        runtime.candidates = [{
            element: paragraph,
            kind: "content",
            reason: "generic-inline-run",
            nodes: [inlineSource],
        }];
        runtime.requests.mockRejectedValueOnce(new Error("provider unavailable"));

        translateBilingualFixture(paragraph, false);
        await finishScheduledWork();

        const failedSegment = paragraph.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        expect(getTranslationState(failedSegment)?.phase).toBe("error");
        expect(runtime.retryCallbacks).toHaveLength(1);

        runtime.retryCallbacks[0]!();
        await finishScheduledWork();

        const translatedSegment = paragraph.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(failedSegment.isConnected).toBe(false);
        expect(getTranslationState(translatedSegment)?.phase).toBe("translated");
        expect(translatedSegment.querySelector(".fluent-read-bilingual-content")?.textContent)
            .toBe("译:Inline retry source ");
        expect(paragraph.querySelector("strong")?.textContent).toBe("keeps structure");
    });

    it.each(["translate-no", "hidden"] as const)(
        "全文会话登记启动前 hover 状态的祖先索引，新增 %s 会恢复且 stop 后不再响应",
        async (guard) => {
            runtime.config.display = 1;
            document.body.innerHTML = `
                <section id="ancestor">
                    <p id="prose">Hover translation exists before full-page discovery.</p>
                </section>
            `;
            const ancestor = document.querySelector<HTMLElement>("#ancestor")!;
            const paragraph = document.querySelector<HTMLElement>("#prose")!;
            setLayoutBox(paragraph, 620, 90);
            runtime.candidates = [{element: paragraph, kind: "content", reason: "paragraph"}];

            translateBilingualFixture(paragraph, false);
            await finishScheduledWork();

            const hoverState = getTranslationState(paragraph)!;
            expect(hoverState.phase).toBe("translated");
            expect(paragraph.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
            expect(runtime.requests).toHaveBeenCalledTimes(1);

            autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(50);

            // 发现流程只能把现有悬浮状态登记到当前全文会话；权威祖先门禁变化前，
            // 不得替换该状态或再次请求。
            expect(getTranslationState(paragraph)).toBe(hoverState);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            const mutationObserver = TestMutationObserver.instances.at(-1)!;

            if (guard === "translate-no") ancestor.setAttribute("translate", "no");
            else ancestor.hidden = true;
            mutationObserver.emit([{
                type: "attributes",
                target: ancestor,
                attributeName: guard === "translate-no" ? "translate" : "hidden",
                addedNodes: [] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            } as unknown as MutationRecord]);
            await finishScheduledWork();

            expect(hoverState.controller.signal.aborted).toBe(true);
            expect(getTranslationState(paragraph)).toBeUndefined();
            expect(paragraph.textContent).toBe("Hover translation exists before full-page discovery.");
            expect(paragraph.querySelectorAll('[data-fr-translation-owned="true"]')).toHaveLength(0);
            expect(runtime.requests).toHaveBeenCalledTimes(1);

            restoreOriginalContent();
            expect(isFullPageTranslationActive()).toBe(false);
            if (guard === "translate-no") ancestor.removeAttribute("translate");
            else ancestor.hidden = false;
            mutationObserver.emit([{
                type: "attributes",
                target: ancestor,
                attributeName: guard === "translate-no" ? "translate" : "hidden",
                addedNodes: [] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            } as unknown as MutationRecord]);
            await finishScheduledWork();
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        },
    );

    it("全文 discovery enter 会登记启动前已提交的 hover synthetic 状态", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = `
            <section id="ancestor">
                <div id="mixed">Readable inline prefix <strong id="emphasis">with emphasized prose.</strong>
                    <p>Independent block child.</p>
                </div>
            </section>
        `;
        const ancestor = document.querySelector<HTMLElement>("#ancestor")!;
        const host = document.querySelector<HTMLElement>("#mixed")!;
        const sourceNodes = [host.firstChild as Text, document.querySelector<HTMLElement>("#emphasis")!] as const;
        setLayoutBox(host, 640, 120);
        runtime.candidates = [{element: host, nodes: sourceNodes, kind: "content", reason: "inline-run"}];

        translateBilingualFixture(host, false);
        await finishScheduledWork();

        const segment = host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        const hoverState = getTranslationState(segment)!;
        expect(hoverState.phase).toBe("translated");
        expect(segment.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        expect(getTranslationState(segment)).toBe(hoverState);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        ancestor.setAttribute("translate", "no");
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "attributes",
            target: ancestor,
            attributeName: "translate",
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();

        expect(hoverState.controller.signal.aborted).toBe(true);
        expect(segment.isConnected).toBe(false);
        expect(ancestor.querySelectorAll(
            '[data-fr-translation-segment="true"], [data-fr-translation-owned="true"]',
        )).toHaveLength(0);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it("全文 discovery enter 会登记启动前 in-flight hover synthetic 状态且旧结果不可覆盖", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = `
            <section id="ancestor">
                <div id="mixed">Readable inline prefix <strong id="emphasis">with emphasized prose.</strong>
                    <p>Independent block child.</p>
                </div>
            </section>
        `;
        const ancestor = document.querySelector<HTMLElement>("#ancestor")!;
        const host = document.querySelector<HTMLElement>("#mixed")!;
        const sourceNodes = [host.firstChild as Text, document.querySelector<HTMLElement>("#emphasis")!] as const;
        setLayoutBox(host, 640, 120);
        runtime.candidates = [{element: host, nodes: sourceNodes, kind: "content", reason: "inline-run"}];
        const pendingRequest = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => pendingRequest.promise);

        translateBilingualFixture(host, false);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();

        const segment = host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        const hoverState = getTranslationState(segment)!;
        expect(hoverState.phase).toBe("loading");
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        expect(getTranslationState(segment)).toBe(hoverState);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        ancestor.hidden = true;
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "attributes",
            target: ancestor,
            attributeName: "hidden",
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);

        expect(hoverState.controller.signal.aborted).toBe(true);
        expect(segment.isConnected).toBe(false);
        pendingRequest.resolve(runtime.requests.mock.calls[0]![0].map((origin) => `旧译:${origin}`));
        await finishScheduledWork();

        expect(ancestor.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(0);
        expect(ancestor.querySelectorAll('[data-fr-translation-owned="true"]')).toHaveLength(0);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it("共享 key 状态会按 candidate owner 到实际 keyedTarget 登记祖先索引", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = `
            <section id="ancestor">
                <div id="owner"><p id="prose">Exact hover target shares a later full-page key.</p></div>
            </section>
        `;
        const ancestor = document.querySelector<HTMLElement>("#ancestor")!;
        const owner = document.querySelector<HTMLElement>("#owner")!;
        const paragraph = document.querySelector<HTMLElement>("#prose")!;
        setLayoutBox(owner, 640, 120);
        setLayoutBox(paragraph, 600, 80);
        runtime.candidates = [{element: paragraph, kind: "content", reason: "exact-hover"}];

        translateBilingualFixture(paragraph, false);
        await finishScheduledWork();
        const hoverState = getTranslationState(paragraph)!;
        expect(hoverState.phase).toBe("translated");
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        runtime.candidates = [{
            element: owner,
            nodes: [paragraph],
            kind: "content",
            reason: "shared-key-inline-run",
        }];
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        expect(getTranslationState(paragraph)).toBe(hoverState);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        ancestor.setAttribute("translate", "no");
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "attributes",
            target: ancestor,
            attributeName: "translate",
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();

        expect(hoverState.controller.signal.aborted).toBe(true);
        expect(getTranslationState(paragraph)).toBeUndefined();
        expect(paragraph.textContent).toBe("Exact hover target shares a later full-page key.");
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    function beforeSpinnerInlineFixture() {
        runtime.config.display = 1;
        runtime.config.useCache = false;
        document.body.innerHTML = '<div id="mixed">Readable inline prefix ' +
            '<strong id="emphasis">with emphasized prose.</strong>' +
            '<p id="block">Independent block child.</p></div>';
        const host = document.querySelector<HTMLElement>('#mixed')!;
        const first = host.firstChild as Text;
        const strong = document.querySelector<HTMLElement>('#emphasis')!;
        const second = strong.firstChild as Text;
        const block = document.querySelector<HTMLElement>('#block')!;
        const sources = [first, strong] as const;
        setLayoutBox(host, 640, 120);
        setViewportRect(host, 0, 120);
        Object.defineProperty(window, 'innerWidth', {configurable: true, value: 800});
        Object.defineProperty(window, 'innerHeight', {configurable: true, value: 600});
        runtime.candidates = [{element: host, nodes: sources, kind: 'content', reason: 'generic-inline-run'}];
        const pending = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => pending.promise);
        return {host, first, strong, second, block, sources, pending};
    }

    it('materialize source moves delivered before the deferred spinner preserve the pending synthetic attempt', async () => {
        const f = beforeSpinnerInlineFixture();
        const icon = document.createElement('img'); icon.setAttribute('src', '../source-icon.png');
        f.strong.appendChild(icon);
        try {
            autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(50);
            TestIntersectionObserver.instances[0]!.emit(f.host, true);
            await vi.advanceTimersByTimeAsync(1);
            await Promise.resolve();

            const segment = f.host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
            const loading = getTranslationState(segment)!;
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            expect(loading).toMatchObject({phase: 'loading', syntheticSegment: true});
            expect(loading.spinner).toBeUndefined();
            expect(Array.from(segment.childNodes)).toEqual(f.sources);
            expect(loading.sourceTextNodes).toEqual([f.first, f.second]);
            expect(loading.sourceHTML).toContain('src="../source-icon.png"');
            expect(f.block.parentNode).toBe(f.host);

            // The actual renderer inserted this segment, then moved first Text and strong into it.
            // Queue the corresponding host add/remove + segment add records before 180ms elapsed.
            const movementRecords = [
                {type: 'childList', target: f.host, addedNodes: [segment], removedNodes: []},
                {type: 'childList', target: f.host, addedNodes: [], removedNodes: [f.first]},
                {type: 'childList', target: segment, addedNodes: [f.first], removedNodes: []},
                {type: 'childList', target: f.host, addedNodes: [], removedNodes: [f.strong]},
                {type: 'childList', target: segment, addedNodes: [f.strong], removedNodes: []},
            ] as unknown as MutationRecord[];
            const observer = TestMutationObserver.instances.at(-1)!;
            observer.emit(movementRecords);

            expect({
                stateIsCurrent: getTranslationState(segment) === loading,
                aborted: loading.controller.signal.aborted,
                segmentConnected: segment.isConnected,
                firstInSegment: f.first.parentNode === segment,
                secondInSegment: segment.contains(f.second),
            }).toEqual({
                stateIsCurrent: true,
                aborted: false,
                segmentConnected: true,
                firstInSegment: true,
                secondInSegment: true,
            });
            expect(getTranslationState(segment)).toBe(loading);
            expect(loading.phase).toBe('loading');
            expect(loading.controller.signal.aborted).toBe(false);
            expect(segment.isConnected).toBe(true);
            expect(f.host.querySelector('[data-fr-translation-segment="true"]')).toBe(segment);
            expect(Array.from(segment.childNodes)).toEqual(f.sources);
            expect(f.strong.firstChild).toBe(f.second);
            expect(f.strong.querySelector('img')).toBe(icon);
            expect(icon.getAttribute('src')).toBe('../source-icon.png');
            expect(runtime.requests).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(100);
            expect(loading.spinner).toBeUndefined();
            expect(getTranslationState(segment)).toBe(loading);
            expect(loading.controller.signal.aborted).toBe(false);
            expect(runtime.requests).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(100);
            const spinner = loading.spinner!;
            expect(spinner.parentNode).toBe(segment);
            observer.emit([{
                type: 'childList', target: segment,
                addedNodes: [spinner], removedNodes: [],
            } as unknown as MutationRecord]);
            expect(getTranslationState(segment)).toBe(loading);
            expect(loading.controller.signal.aborted).toBe(false);
            expect(runtime.requests).toHaveBeenCalledTimes(1);

            f.pending.resolve(runtime.requests.mock.calls[0]![0].map(origin => `译:${origin}`));
            await finishScheduledWork();
            expect(getTranslationState(segment)).toBe(loading);
            expect(loading.phase).toBe('translated');
            expect(segment.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
            expect(segment.contains(f.first)).toBe(true);
            expect(segment.contains(f.second)).toBe(true);
            expect(f.strong.firstChild).toBe(f.second);
            expect(f.block.parentNode).toBe(f.host);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        } finally {
            restoreOriginalContent();
            f.pending.resolve(runtime.requests.mock.calls[0]?.[0].map(origin => `清理:${origin}`) ?? []);
            await finishScheduledWork();
        }
    });

    it.each(['edit', 'remove', 'reorder'] as const)(
        'a real host %s before the spinner still aborts and unwraps the old attempt, then translates the live source',
        async kind => {
            const f = beforeSpinnerInlineFixture();
            try {
                autoTranslateEnglishPage();
                await vi.advanceTimersByTimeAsync(50);
                const visibility = TestIntersectionObserver.instances[0]!;
                visibility.emit(f.host, true);
                await vi.advanceTimersByTimeAsync(1);
                await Promise.resolve();
                const segment = f.host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
                const old = getTranslationState(segment)!;
                expect(old.phase).toBe('loading');
                expect(old.spinner).toBeUndefined();
                expect(runtime.requests).toHaveBeenCalledTimes(1);
                expect(old.sourceTextNodes).toEqual([f.first, f.second]);

                let liveNodes: readonly Node[] = f.sources;
                let records: MutationRecord[];
                if (kind === 'edit') {
                    f.first.nodeValue = 'The host replaced this inline source before the spinner ';
                    records = [{type: 'characterData', target: f.first}] as unknown as MutationRecord[];
                } else if (kind === 'remove') {
                    f.strong.remove();
                    liveNodes = [f.first];
                    records = [{type: 'childList', target: segment, addedNodes: [], removedNodes: [f.strong]}] as unknown as MutationRecord[];
                } else {
                    segment.insertBefore(f.strong, f.first);
                    liveNodes = [f.strong, f.first];
                    records = [
                        {type: 'childList', target: segment, addedNodes: [], removedNodes: [f.strong]},
                        {type: 'childList', target: segment, addedNodes: [f.strong], removedNodes: []},
                    ] as unknown as MutationRecord[];
                }
                // The source candidate port presents the live post-host-edit nodes; it copies no cancellation rule.
                runtime.candidates = [{element: f.host, nodes: liveNodes, kind: 'content', reason: 'generic-inline-run'}];
                TestMutationObserver.instances.at(-1)!.emit(records);

                expect(old.controller.signal.aborted).toBe(true);
                expect(segment.isConnected).toBe(false);
                expect(getTranslationState(segment)).toBeUndefined();
                expect(f.first.parentNode).toBe(f.host);
                expect(f.block.parentNode).toBe(f.host);
                expect(f.strong.firstChild).toBe(f.second);
                if (kind === 'remove') expect(f.strong.isConnected).toBe(false);
                else expect(f.strong.parentNode).toBe(f.host);
                expect(Array.from(f.host.childNodes).slice(0, liveNodes.length)).toEqual(liveNodes);

                await vi.advanceTimersByTimeAsync(50);
                visibility.emit(f.host, true);
                await finishScheduledWork();
                expect(runtime.requests).toHaveBeenCalledTimes(2);
                const current = f.host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
                const currentState = getTranslationState(current)!;
                expect(current).not.toBe(segment);
                expect(currentState.phase).toBe('translated');
                expect(current.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
                const currentDOM = f.host.innerHTML;

                f.pending.resolve(runtime.requests.mock.calls[0]![0].map(origin => `迟到旧译:${origin}`));
                await finishScheduledWork();
                expect(f.host.innerHTML).toBe(currentDOM);
                expect(getTranslationState(current)).toBe(currentState);
                expect(f.host.textContent).not.toContain('迟到旧译:');
                expect(runtime.requests).toHaveBeenCalledTimes(2);
            } finally {
                restoreOriginalContent();
                f.pending.resolve(runtime.requests.mock.calls[0]?.[0].map(origin => `清理:${origin}`) ?? []);
                await finishScheduledWork();
            }
        },
    );
    it.each(['unregistered-owned', 'detached-spinner'] as const)(
        'an unexpected %s synthetic artifact still invalidates the pending source owner',
        async kind => {
            const f = beforeSpinnerInlineFixture();
            try {
                autoTranslateEnglishPage();
                await vi.advanceTimersByTimeAsync(50);
                const visibility = TestIntersectionObserver.instances[0]!;
                visibility.emit(f.host, true);
                await vi.advanceTimersByTimeAsync(1);
                await Promise.resolve();
                const segment = f.host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
                const old = getTranslationState(segment)!;
                expect(old.phase).toBe('loading');
                expect(old.spinner).toBeUndefined();
                expect(old.sourceTextNodes).toEqual([f.first, f.second]);
                expect(runtime.requests).toHaveBeenCalledTimes(1);

                let artifact: HTMLElement;
                let records: MutationRecord[];
                if (kind === 'unregistered-owned') {
                    artifact = document.createElement('span');
                    artifact.setAttribute('data-fr-translation-owned', 'true');
                    artifact.textContent = 'Host inserted an unregistered lookalike before the spinner';
                    segment.appendChild(artifact);
                    expect(old.spinner).toBeUndefined();
                    records = [{type: 'childList', target: segment, addedNodes: [artifact], removedNodes: []}] as unknown as MutationRecord[];
                } else {
                    await vi.advanceTimersByTimeAsync(180);
                    artifact = old.spinner!;
                    expect(artifact.parentNode).toBe(segment);
                    artifact.remove();
                    expect(old.spinner).toBe(artifact);
                    expect(artifact.parentNode).toBeNull();
                    records = [{type: 'childList', target: segment, addedNodes: [], removedNodes: [artifact]}] as unknown as MutationRecord[];
                }
                TestMutationObserver.instances.at(-1)!.emit(records);

                expect(old.controller.signal.aborted).toBe(true);
                expect(segment.isConnected).toBe(false);
                expect(getTranslationState(segment)).toBeUndefined();
                expect(artifact.isConnected).toBe(false);
                expect(f.first.parentNode).toBe(f.host);
                expect(f.strong.parentNode).toBe(f.host);
                expect(f.strong.firstChild).toBe(f.second);
                expect(f.block.parentNode).toBe(f.host);

                // The controlled provider ignores AbortSignal; settle its old session result before re-entry.
                f.pending.resolve(runtime.requests.mock.calls[0]![0].map(origin => `译:${origin}`));
                await finishScheduledWork();
                if (kind === 'detached-spinner') {
                    // A removed registered artifact also participates in disconnected-owner pruning.
                    // This control proves invalidation and rejects late commit, without prescribing cache/retry policy.
                    expect(old.controller.signal.aborted).toBe(true);
                    expect(segment.isConnected).toBe(false);
                    expect(getTranslationState(segment)).toBeUndefined();
                    expect(artifact.isConnected).toBe(false);
                    expect(f.first.parentNode).toBe(f.host);
                    expect(f.strong.parentNode).toBe(f.host);
                    expect(f.strong.firstChild).toBe(f.second);
                    expect(f.host.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(0);
                    expect(f.host.textContent).not.toContain('译:');
                    return;
                }
                visibility.emit(f.host, true);
                await finishScheduledWork();
                const current = f.host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
                const fresh = getTranslationState(current)!;
                expect(current).not.toBeNull();
                expect(current).not.toBe(segment);
                expect(fresh).not.toBe(old);
                expect(fresh.phase).toBe('translated');
                expect(fresh.controller.signal.aborted).toBe(false);
                expect(fresh.sourceTextNodes).toEqual([f.first, f.second]);
                // The unchanged source may share the existing session request, as in the prior lookalike guard.
                expect(runtime.requests).toHaveBeenCalledTimes(1);

                await finishScheduledWork();
                expect(getTranslationState(current)).toBe(fresh);
                expect(fresh.phase).toBe('translated');
                expect(current.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
                expect(current.contains(f.first)).toBe(true);
                expect(current.contains(f.second)).toBe(true);
                expect(artifact.isConnected).toBe(false);
                expect(runtime.requests).toHaveBeenCalledTimes(1);
            } finally {
                restoreOriginalContent();
                f.pending.resolve(runtime.requests.mock.calls[0]?.[0].map(origin => `清理:${origin}`) ?? []);
                await finishScheduledWork();
            }
        },
    );

    it("异步 nodes 候选只忽略 synthetic source 迁移与当前 spinner 的真实 childList 记录", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = `
            <div id="mixed">Readable inline prefix <strong id="emphasis">with emphasized prose.</strong>
                <p>Independent block child.</p>
            </div>
        `;
        const host = document.querySelector<HTMLElement>("#mixed")!;
        const sourceText = host.firstChild as Text;
        const emphasis = document.querySelector<HTMLElement>("#emphasis")!;
        const sourceNodes = [sourceText, emphasis] as const;
        setLayoutBox(host, 640, 120);
        runtime.candidates = [{element: host, nodes: sourceNodes, kind: "content", reason: "inline-run"}];
        const pendingRequest = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => pendingRequest.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const visibilityObserver = TestIntersectionObserver.instances[0]!;
        visibilityObserver.emit(host, true);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(180); // 慢请求才挂载段内 loading。
        const segment = host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        const spinner = segment.querySelector<HTMLElement>('[data-fr-translation-owned="true"]')!;
        expect(Array.from(segment.childNodes).filter((node) => node !== spinner)).toEqual(sourceNodes);
        const nativeCloneNode = segment.cloneNode.bind(segment);
        let snapshotCloneCalls = 0;
        Object.defineProperty(segment, "cloneNode", {
            configurable: true,
            value: (deep?: boolean) => {
                snapshotCloneCalls += 1;
                return nativeCloneNode(deep);
            },
        });

        // 这些是 materialize 后真实的实时 Node 身份：宿主获得片段，来源节点移入片段，
        // 同一片段再接收唯一由状态拥有的 spinner。
        TestMutationObserver.instances.at(-1)!.emit([
            {
                type: "childList",
                target: host,
                addedNodes: [segment] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            },
            ...sourceNodes.map((node) => ({
                type: "childList",
                target: host,
                addedNodes: [] as unknown as NodeList,
                removedNodes: [node] as unknown as NodeList,
            })),
            ...Array.from({length: 64}, () => ({
                type: "childList",
                target: segment,
                addedNodes: [...sourceNodes, spinner] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            })),
        ] as unknown as MutationRecord[]);
        await vi.advanceTimersByTimeAsync(100);

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(snapshotCloneCalls).toBe(1);
        expect(segment.isConnected).toBe(true);
        pendingRequest.resolve(runtime.requests.mock.calls[0]![0].map((origin) => `译:${origin}`));
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(segment.isConnected).toBe(true);
        expect(segment.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
    });

    it("已译 synthetic inline-run 的祖先新增 translate=no 会 abort、unwrap，移除后复用会话结果", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = `
            <section id="ancestor">
                <div id="mixed">Readable inline prefix <strong id="emphasis">with emphasized prose.</strong>
                    <p>Independent block child.</p>
                </div>
            </section>
        `;
        const ancestor = document.querySelector<HTMLElement>("#ancestor")!;
        const host = document.querySelector<HTMLElement>("#mixed")!;
        const sourceNodes = [host.firstChild as Text, document.querySelector<HTMLElement>("#emphasis")!] as const;
        setLayoutBox(host, 640, 120);
        runtime.candidates = [{element: host, nodes: sourceNodes, kind: "content", reason: "inline-run"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const visibilityObserver = TestIntersectionObserver.instances[0]!;
        visibilityObserver.emit(host, true);
        await finishScheduledWork();

        const firstSegment = host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        const firstState = getTranslationState(firstSegment)!;
        expect(firstSegment.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
        expect(firstState.controller.signal.aborted).toBe(false);

        ancestor.setAttribute("translate", "no");
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "attributes",
            target: ancestor,
            attributeName: "translate",
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();

        expect(firstState.controller.signal.aborted).toBe(true);
        expect(firstSegment.isConnected).toBe(false);
        expect(ancestor.querySelectorAll(
            '[data-fr-translation-segment="true"], [data-fr-translation-owned="true"]',
        )).toHaveLength(0);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        ancestor.removeAttribute("translate");
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "attributes",
            target: ancestor,
            attributeName: "translate",
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await vi.advanceTimersByTimeAsync(50);
        visibilityObserver.emit(host, true);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(host.querySelectorAll('[data-fr-translation-segment="true"]')).toHaveLength(1);
        expect(host.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
    });

    it("in-flight synthetic inline-run 隐藏时不提交，解除后由新 generation 复用结果", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = `
            <section id="ancestor">
                <div id="mixed">Readable inline prefix <strong id="emphasis">with emphasized prose.</strong>
                    <p>Independent block child.</p>
                </div>
            </section>
        `;
        const ancestor = document.querySelector<HTMLElement>("#ancestor")!;
        const host = document.querySelector<HTMLElement>("#mixed")!;
        const sourceNodes = [host.firstChild as Text, document.querySelector<HTMLElement>("#emphasis")!] as const;
        setLayoutBox(host, 640, 120);
        runtime.candidates = [{element: host, nodes: sourceNodes, kind: "content", reason: "inline-run"}];
        const firstRequest = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => firstRequest.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const visibilityObserver = TestIntersectionObserver.instances[0]!;
        visibilityObserver.emit(host, true);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();

        const firstSegment = host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        const firstState = getTranslationState(firstSegment)!;
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(firstState.phase).toBe("loading");

        ancestor.hidden = true;
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "attributes",
            target: ancestor,
            attributeName: "hidden",
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);

        expect(firstState.controller.signal.aborted).toBe(true);
        expect(firstSegment.isConnected).toBe(false);
        expect(ancestor.querySelectorAll(
            '[data-fr-translation-segment="true"], [data-fr-translation-owned="true"]',
        )).toHaveLength(0);

        firstRequest.resolve(runtime.requests.mock.calls[0]![0].map((origin) => `旧译:${origin}`));
        await finishScheduledWork();
        expect(ancestor.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(0);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        ancestor.hidden = false;
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "attributes",
            target: ancestor,
            attributeName: "hidden",
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await vi.advanceTimersByTimeAsync(50);
        visibilityObserver.emit(host, true);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(host.querySelectorAll('[data-fr-translation-segment="true"]')).toHaveLength(1);
        expect(host.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
        expect(host.textContent).toContain("旧译:");
    });

    it("loading synthetic 内新增 lookalike owned artifact 后安全恢复并复用原请求", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = `
            <div id="mixed">Readable inline prefix <strong id="emphasis">with emphasized prose.</strong>
                <p>Independent block child.</p>
            </div>
        `;
        const host = document.querySelector<HTMLElement>("#mixed")!;
        const sourceText = host.firstChild as Text;
        const emphasis = document.querySelector<HTMLElement>("#emphasis")!;
        const sourceNodes = [sourceText, emphasis] as const;
        setLayoutBox(host, 640, 120);
        runtime.candidates = [{element: host, nodes: sourceNodes, kind: "content", reason: "inline-run"}];
        const firstRequest = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => firstRequest.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const visibilityObserver = TestIntersectionObserver.instances[0]!;
        visibilityObserver.emit(host, true);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();

        await vi.advanceTimersByTimeAsync(180); // 慢请求才挂载段内 loading。
        const segment = host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        const spinner = segment.querySelector<HTMLElement>('[data-fr-translation-owned="true"]')!;
        const mutationObserver = TestMutationObserver.instances.at(-1)!;
        mutationObserver.emit([{
            type: "childList",
            target: segment,
            addedNodes: [...sourceNodes, spinner] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        expect(segment.isConnected).toBe(true);

        const lookalike = document.createElement("span");
        lookalike.setAttribute("data-fr-translation-owned", "true");
        lookalike.textContent = "Host inserted lookalike artifact";
        segment.appendChild(lookalike);
        mutationObserver.emit([{
            type: "childList",
            target: segment,
            addedNodes: [lookalike] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);

        expect(segment.isConnected).toBe(false);
        expect(lookalike.isConnected).toBe(false);
        firstRequest.resolve(runtime.requests.mock.calls[0]![0].map((origin) => `译:${origin}`));
        await finishScheduledWork();
        visibilityObserver.emit(host, true);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(host.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
    });

    it("AI 上下文请求在 attribute/owner 与下一代 source 依次失效后只提交最新 generation", async () => {
        runtime.config.service = "ai";
        runtime.config.model.ai = "ai-model";
        runtime.config.enableAIContext = true;
        document.body.innerHTML = `
            <article id="owner" data-layout="paragraph">
                <p id="math">A long perspective paragraph with an inline formula.</p>
            </article>
        `;
        const owner = document.querySelector<HTMLElement>("#owner")!;
        const paragraph = document.querySelector<HTMLElement>("#math")!;
        setLayoutBox(owner, 750, 180);
        setLayoutBox(paragraph, 750, 140);
        runtime.candidates = [{element: paragraph, kind: "content", reason: "paragraph"}];

        const firstRequest = deferred<string[]>();
        const secondRequest = deferred<string[]>();
        runtime.requests
            .mockImplementationOnce(() => firstRequest.promise)
            .mockImplementationOnce(() => secondRequest.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const observer = TestIntersectionObserver.instances[0]!;
        observer.emit(paragraph, true);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(runtime.requests).toHaveBeenNthCalledWith(1, [
            "A long perspective paragraph with an inline formula.",
        ]);

        // 首先只使语义所有权失效，并刻意保持原文不变，以证明此路径依赖提交时复验候选，
        // 而不是仅依赖来源快照检查。
        owner.setAttribute("data-layout", "article");
        runtime.candidates = [{element: owner, kind: "content", reason: "article-prose"}];
        firstRequest.resolve(["译:A long perspective paragraph with an inline formula."]);

        await waitForRequestCount(2);
        expect(runtime.requests).toHaveBeenNthCalledWith(2, [
            "A long perspective paragraph with an inline formula.",
        ]);

        // 新 ARTICLE generation 进入在途状态后改变其原文并完成旧请求；生命周期重试
        // 必须按新来源签名重置，且只能提交第三 generation。
        paragraph.firstChild!.nodeValue = "The settled perspective paragraph keeps the inline formula intact.";
        secondRequest.resolve(["译:A long perspective paragraph with an inline formula."]);

        await finishScheduledWork();

        // 安静窗口结束后模拟浏览器对重新观察的锚点派发 IO。
        observer.emit(owner, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(3);
        expect(runtime.requests).toHaveBeenNthCalledWith(3, [
            "The settled perspective paragraph keeps the inline formula intact.",
        ]);
        expect(singleTranslationText(paragraph)).toBe("译:The settled perspective paragraph keeps the inline formula intact.");

        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(3);
    });

    async function startUnchangedReceiptCase(output: string | null = ' Spec ', mode: 'viewport' | 'all' = 'viewport') {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = mode;
        document.body.innerHTML = '<h2 id="receipt-owner">Spec</h2><h2 id="other-owner">Spec</h2>';
        const owner = document.querySelector<HTMLElement>('#receipt-owner')!;
        setLayoutBox(owner, 300, 48);
        runtime.candidates = [{element: owner, kind: 'content', reason: 'heading'}];
        runtime.requests.mockImplementation(async () => output === null ? [] : [output]);
        autoTranslateEnglishPage();
        const sessionId = getFullPageTranslationFrameState().sessionId!;
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(owner, true);
        await finishScheduledWork();
        return {owner, sessionId};
    }

    it('accepted identical result has exact owner/source/session evidence and no duplicate DOM', async () => {
        const {owner, sessionId} = await startUnchangedReceiptCase();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec')).toMatchObject({
            status: 'available', reason: 'accepted-result-identical', sessionId,
            source: 'Spec', sources: ['Spec'], outputs: [' Spec '], sourceCurrent: true,
            requestBoundary: 'accepted-same-session-result-reuse', upstreamDispatchAndRoute: 'unavailable',
        });
        expect(owner.textContent).toBe('Spec');
        expect(owner.querySelector('[data-fr-translation-owned="true"]')).toBeNull();
        expect(getTranslationState(owner)).toBeUndefined();
        expect(readFullPageUnchangedCompletion(document.querySelector<HTMLElement>('#other-owner')!, sessionId, 'Spec').status).toBe('unavailable');
        expect(readFullPageUnchangedCompletion(owner, sessionId + 1, 'Spec').status).toBe('unavailable');
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'PUT').status).toBe('unavailable');
    });

    it.each([null, '', '   '])('empty/incomplete result %s cannot certify unchanged completion', async output => {
        const {owner, sessionId} = await startUnchangedReceiptCase(output);
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
    });

    it('preflight language skip does not masquerade as a completed request', async () => {
        runtime.clearlyTargetLanguage.mockReturnValue(true);
        const {owner, sessionId} = await startUnchangedReceiptCase();
        expect(runtime.requests).not.toHaveBeenCalled();
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
    });

    it('a source-language filter skip does not create an unchanged provider receipt or trigger same-language notice', async () => {
        runtime.config.from = 'ja';
        runtime.config.pageSourceLanguageOnly = true;
        runtime.clearlyTargetLanguage.mockReturnValue(true);
        const {owner, sessionId} = await startUnchangedReceiptCase();
        expect(runtime.requests).not.toHaveBeenCalled();
        expect(owner.textContent).toBe('Spec');
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
        expect(getFullPageTranslationDiagnostic()?.code).not.toBe('same-target-language');
    });

    it('same-text Text replacement, route epoch and restore invalidate exact completion evidence', async () => {
        const {owner, sessionId} = await startUnchangedReceiptCase();
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('available');
        const original = owner.firstChild!;
        owner.replaceChild(document.createTextNode('Spec'), original);
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
        owner.replaceChild(original, owner.firstChild!);
        resetFullPageTranslationRouteState();
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
        restoreOriginalContent();
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
    });

    it('same-session exact semantic source edit-and-return reuses historical acceptance without a new request', async () => {
        const {owner, sessionId} = await startUnchangedReceiptCase();
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('available');
        const text = owner.firstChild!;
        text.nodeValue = 'Changed source';
        text.nodeValue = 'Spec';
        TestMutationObserver.instances.at(-1)!.emit([{
            type: 'characterData', target: text, addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec')).toMatchObject({
            status: 'available', requestBoundary: 'accepted-same-session-result-reuse', upstreamDispatchAndRoute: 'unavailable',
        });
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it('cancellation before an identical late result cannot certify the old session', async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<h2 id="cancelled-receipt">Spec</h2>';
        const owner = document.querySelector<HTMLElement>('#cancelled-receipt')!;
        setLayoutBox(owner, 300, 48);
        runtime.candidates = [{element: owner, kind: 'content', reason: 'heading'}];
        const pending = deferred<string[]>();
        runtime.requests.mockImplementation(() => pending.promise);
        autoTranslateEnglishPage();
        const oldSessionId = getFullPageTranslationFrameState().sessionId!;
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(owner, true);
        await vi.advanceTimersByTimeAsync(100);
        restoreOriginalContent();
        pending.resolve(['Spec']);
        await finishScheduledWork();
        expect(readFullPageUnchangedCompletion(owner, oldSessionId, 'Spec').status).toBe('unavailable');
        expect(owner.textContent).toBe('Spec');
        expect(owner.querySelector('[data-fr-translation-owned="true"]')).toBeNull();
    });

    it('unrelated host mutations preserve exact owner completion evidence', async () => {
        const {owner, sessionId} = await startUnchangedReceiptCase();
        const neighbor = document.querySelector<HTMLElement>('#other-owner')!;
        neighbor.firstChild!.nodeValue = 'Different neighboring source';
        TestMutationObserver.instances.at(-1)!.emit([{
            type: 'characterData', target: neighbor.firstChild!, addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('available');
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it('new invocation revokes an earlier completion even when the new result fails', async () => {
        const {owner, sessionId} = await startUnchangedReceiptCase();
        runtime.requests.mockRejectedValue(new Error('new invocation failed'));
        const candidate = {element: owner, kind: 'content' as const, reason: 'heading'};
        const attempt = translateTarget(candidate, 'bilingual', false);
        await finishScheduledWork();
        await attempt;
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
    });

    it('current owner policy and structure must still match the accepted proof', async () => {
        const {owner, sessionId} = await startUnchangedReceiptCase();
        const completion = readFullPageUnchangedCompletion(owner, sessionId, 'Spec');
        expect(completion.status).toBe('available');
        runtime.candidateEligible.mockReturnValue(false);
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
        runtime.candidateEligible.mockReturnValue(true);
        owner.setAttribute('lang', 'fr');
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
        owner.removeAttribute('lang');
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec')).toEqual(completion);
    });

    it('stability skip cannot inherit acceptance and settled changed-source work renders distinctly', async () => {
        const {owner, sessionId} = await startUnchangedReceiptCase(' Spec ', 'all');
        setViewportRect(owner, 0, 48);
        owner.firstChild!.nodeValue = 'PUT';
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'PUT').status).toBe('unavailable');
        runtime.requests.mockImplementation(async () => ['卖权']);
        TestMutationObserver.instances.at(-1)!.emit([{
            type: 'characterData', target: owner.firstChild!, addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await vi.advanceTimersByTimeAsync(51);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(getTranslationState(owner)).toBeUndefined();
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'PUT').status).toBe('unavailable');
        await finishScheduledWork();
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'PUT').status).toBe('unavailable');
        expect(owner.querySelector('.fluent-read-bilingual-content')?.textContent).toBe('卖权');
    });

    it('pending, failed or cancelled owner attempts never receive completion evidence', async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<h2 id="pending-receipt">Spec</h2>';
        const owner = document.querySelector<HTMLElement>('#pending-receipt')!;
        setLayoutBox(owner, 300, 48);
        runtime.candidates = [{element: owner, kind: 'content', reason: 'heading'}];
        const pending = deferred<string[]>();
        runtime.requests.mockImplementation(() => pending.promise);
        autoTranslateEnglishPage();
        const sessionId = getFullPageTranslationFrameState().sessionId!;
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(owner, true);
        await vi.advanceTimersByTimeAsync(100);
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
        pending.reject(new Error('provider failed'));
        await finishScheduledWork();
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
        restoreOriginalContent();
        expect(readFullPageUnchangedCompletion(owner, sessionId, 'Spec').status).toBe('unavailable');
    });

    it("显式 unchanged 在同一全文会话形成 source 签名墓碑，普通 rescan 不重复请求", async () => {
        document.body.innerHTML = '<h1 id="brand">Microsoft</h1>';
        const brand = document.querySelector<HTMLElement>("#brand")!;
        setLayoutBox(brand, 300, 48);
        runtime.candidates = [{element: brand, kind: "content", reason: "heading"}];
        runtime.requests.mockImplementation(async (origins) => [...origins]);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(brand, true);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(brand.textContent).toBe("Microsoft");

        brand.className = "layout-only-change";
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "attributes",
            target: brand,
            attributeName: "class",
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it.each([
        {display: 0, expectedLayoutChecks: 0, label: "single"},
        {display: 1, expectedLayoutChecks: 1, label: "bilingual"},
    ] as const)(
        "$label 已译内容发生纯布局 mutation 时只为双语 wrapper 续租 unclamp",
        async ({display, expectedLayoutChecks}) => {
            runtime.config.display = display;
            document.body.innerHTML = '<p id="prose">Stable source under a layout-only mutation.</p>';
            const paragraph = document.querySelector<HTMLElement>("#prose")!;
            setLayoutBox(paragraph, 620, 90);
            runtime.candidates = [{element: paragraph, kind: "content", reason: "paragraph"}];

            autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(50);
            TestIntersectionObserver.instances[0]!.emit(paragraph, true);
            await finishScheduledWork();
            expect(getTranslationState(paragraph)?.phase).toBe("translated");

            paragraph.classList.add("host-layout-update");
            TestMutationObserver.instances.at(-1)!.emit([{
                type: "attributes",
                target: paragraph,
                attributeName: "class",
                addedNodes: [] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            } as unknown as MutationRecord]);
            await finishScheduledWork();

            expect(runtime.ensureTranslationTruncationLayout)
                .toHaveBeenCalledTimes(expectedLayoutChecks);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        },
    );

    it("仅译文保留动态组件的原 Text，宿主一致性校验不再与重译循环争用", async () => {
        runtime.config.display = 0;
        runtime.config.fullPageTranslationMode = "all";
        document.body.innerHTML = '<relative-time id="time">12 hours ago</relative-time>';
        const time = document.querySelector<HTMLElement>("#time")!;
        const originalText = time.firstChild as Text;
        setLayoutBox(time, 120, 24);
        runtime.candidates = [{element: time, kind: "content", reason: "generic-text-container"}];

        autoTranslateEnglishPage();
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(runtime.requests).toHaveBeenCalledWith(["12 hours ago"]);
        expect(singleTranslationText(time)).toBe("译:12 hours ago");
        expect(time.textContent).toBe("12 hours ago");
        expect(time.querySelector('.fluent-read-single-slot')?.firstChild).toBe(originalText);

        // GitHub 这类组件会读取 textContent 并在值偏离时写回。旧实现每轮
        // 都会看到译文并写回英文；新实现中连续校验不产生任何 mutation。
        let hostCorrections = 0;
        for (let index = 0; index < 5; index += 1) {
            if (time.textContent !== "12 hours ago") {
                time.textContent = "12 hours ago";
                hostCorrections += 1;
            }
        }
        expect(hostCorrections).toBe(0);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        restoreOriginalContent();
        expect(time.textContent).toBe("12 hours ago");
        expect(time.querySelector('.fluent-read-single-slot')).toBeNull();
    });

    it("仅译文 slot 内部的 childList mutation 不应触发 GitHub 侧边栏翻译恢复循环", async () => {
        runtime.config.display = 0;
        runtime.config.fullPageTranslationMode = "all";
        document.body.innerHTML = '<relative-time id="sidebar-time">12 hours ago</relative-time>';
        const time = document.querySelector<HTMLElement>("#sidebar-time")!;
        setLayoutBox(time, 120, 24);
        runtime.candidates = [{element: time, kind: "content", reason: "generic-text-container"}];

        autoTranslateEnglishPage();
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        const slot = time.querySelector<HTMLElement>(".fluent-read-single-slot")!;
        const source = slot.firstChild!;
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "childList",
            target: slot,
            addedNodes: [source] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(getTranslationState(time)?.phase).toBe("translated");
        expect(singleTranslationText(time)).toBe("译:12 hours ago");

        source.nodeValue = "13 hours ago";
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "characterData",
            target: source,
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requests).toHaveBeenLastCalledWith(["13 hours ago"]);
    });

    it("X 虚拟列表在请求进行中重建相同原文时不应取消当前翻译请求", async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = "all";
        const source = "The same X post survives a virtualized layout update.";
        document.body.innerHTML = `<article data-testid="tweet"><div id="tweet-text" data-testid="tweetText">${source}</div></article>`;
        const tweetText = document.querySelector<HTMLElement>("#tweet-text")!;
        setLayoutBox(tweetText, 620, 96);
        runtime.candidates = [{element: tweetText, kind: "content", reason: "x-post-text", adapterId: "x"}];

        const request = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => request.promise);

        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        const previousSource = tweetText.firstChild!;
        const spinner = tweetText.querySelector<HTMLElement>("[data-fr-translation-owned=\"true\"]")!;
        const replacementSource = document.createTextNode(source);
        tweetText.replaceChildren(replacementSource);
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "childList",
            target: tweetText,
            addedNodes: [replacementSource] as unknown as NodeList,
            removedNodes: [previousSource, spinner] as unknown as NodeList,
        } as unknown as MutationRecord]);

        expect(runtime.cancelQueue).not.toHaveBeenCalled();
        request.resolve([`译:${source}`]);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(tweetText.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
    });

    it("仅译文 X 文本在请求进行中重建相同原文时仍复用当前 generation", async () => {
        runtime.config.display = 0;
        runtime.config.fullPageTranslationMode = "all";
        const source = "The same X post stays readable in translation-only mode.";
        document.body.innerHTML = `<article data-testid="tweet"><div id="tweet-text" data-testid="tweetText">${source}</div></article>`;
        const tweetText = document.querySelector<HTMLElement>("#tweet-text")!;
        setLayoutBox(tweetText, 620, 96);
        runtime.candidates = [{element: tweetText, kind: "content", reason: "x-post-text", adapterId: "x"}];

        const request = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => request.promise);

        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        const previousSource = tweetText.firstChild!;
        const spinner = tweetText.querySelector<HTMLElement>("[data-fr-translation-owned=\"true\"]")!;
        const replacementSource = document.createTextNode(source);
        tweetText.replaceChildren(replacementSource);
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "childList",
            target: tweetText,
            addedNodes: [replacementSource] as unknown as NodeList,
            removedNodes: [previousSource, spinner] as unknown as NodeList,
        } as unknown as MutationRecord]);

        expect(runtime.cancelQueue).not.toHaveBeenCalled();
        request.resolve([`译:${source}`]);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(singleTranslationText(tweetText)).toBe(`译:${source}`);
    });

    it('本地视口在隐藏期间暂停，返回时只提交仍在视口中的段落，滚动时不积压第二条', async () => {
        runtime.config.service = 'localTranslation';
        document.body.innerHTML = '<p>Skipped while in another tab.</p><p>First visible sentence.</p><p>Second visible sentence.</p>';
        const paragraphs = [...document.querySelectorAll('p')];
        paragraphs.forEach((p, i) => {setLayoutBox(p, 600, 80); setViewportRect(p, i * 100);});
        runtime.candidates = paragraphs.map(element => ({element, kind: 'content', reason: 'paragraph'}));
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const observer = TestIntersectionObserver.instances[0]!;
        Object.defineProperty(document, 'visibilityState', {value: 'hidden'});
        document.dispatchEvent(new window.Event('visibilitychange'));
        paragraphs.forEach(p => observer.emit(p, true));
        await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();
        observer.emit(paragraphs[0]!, false);
        await finishScheduledWork();
        const first = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => first.promise);
        Object.defineProperty(document, 'visibilityState', {value: 'visible'});
        document.dispatchEvent(new window.Event('visibilitychange'));
        document.dispatchEvent(new window.Event('scroll'));
        await vi.advanceTimersByTimeAsync(150);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(runtime.requestOptions[0]).toMatchObject({priority: 'batch'});
        expect(runtime.requests).toHaveBeenCalledWith(['First visible sentence.']);
        await vi.advanceTimersByTimeAsync(100);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        first.resolve(['第一句。']);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenLastCalledWith(['Second visible sentence.']);
    });

    it('连续滚动不重置可见派发时刻，单槽预算逐段可读且不预取离屏内容', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.maxConcurrentTranslations = 1;
        document.body.innerHTML = Array.from({length: 5}, (_, index) => `<p>Readable scrolling paragraph ${index}.</p>`).join('');
        const paragraphs = [...document.querySelectorAll<HTMLElement>('p')];
        paragraphs.forEach((element, index) => {
            setLayoutBox(element, 600, 80);
            setViewportRect(element, [80, 180, 280, 800, 2000][index]!);
        });
        runtime.candidates = paragraphs.map(element => ({element, kind: 'content', reason: 'paragraph'}));
        Object.defineProperty(window, 'innerHeight', {configurable: true, value: 600});
        autoTranslateEnglishPage();
        document.dispatchEvent(new window.Event('scroll'));
        await vi.advanceTimersByTimeAsync(80);
        document.dispatchEvent(new window.Event('scroll'));
        expect(runtime.requests).toHaveBeenCalledTimes(0);
        await vi.advanceTimersByTimeAsync(41);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        // 已完成段在滚动期间可读，不等空闲，也不占满所有配置槽位。
        await vi.advanceTimersByTimeAsync(2);
        expect(paragraphs[0]!.querySelector('.fluent-read-bilingual-content')?.textContent).toContain('译:');
        for (let tick = 0; tick < 8; tick++) {
            document.dispatchEvent(new window.Event('scroll'));
            await vi.advanceTimersByTimeAsync(80);
        }
        expect(runtime.requests).toHaveBeenCalledTimes(3);
        expect(paragraphs.slice(0, 3).map(element => element.querySelectorAll('.fluent-read-bilingual-content').length)).toEqual([1, 1, 1]);
        expect(paragraphs[3]!.querySelector('.fluent-read-bilingual-content')).toBeNull();
        await vi.advanceTimersByTimeAsync(220);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(5);
    });

    it('滚动派发高并发配置时每批仍最多三个可见候选，并保留原生合批', async () => {
        replaceGlobal('performance', {now: () => Date.now()});
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.maxConcurrentTranslations = 10;
        runtime.nativeBatchEnabled = true;
        document.body.innerHTML = Array.from({length: 6}, (_, index) => `<p>Current visible reading paragraph ${index}.</p>`).join('');
        const paragraphs = [...document.querySelectorAll<HTMLElement>('p')];
        paragraphs.forEach((element, index) => {setLayoutBox(element, 600, 60); setViewportRect(element, 80 + index * 70, 60);});
        Object.defineProperty(window, 'innerHeight', {configurable: true, value: 600});
        runtime.candidates = paragraphs.map(element => ({element, kind: 'content', reason: 'paragraph'}));
        const batch = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => batch.promise);
        autoTranslateEnglishPage();
        document.dispatchEvent(new window.Event('scroll'));
        await vi.advanceTimersByTimeAsync(80);
        document.dispatchEvent(new window.Event('scroll'));
        await vi.advanceTimersByTimeAsync(41);
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(runtime.requests.mock.calls[0]![0]).toHaveLength(3);
        batch.resolve(runtime.requests.mock.calls[0]![0].map(origin => `译:${origin}`));
        await vi.advanceTimersByTimeAsync(2);
        expect(paragraphs.slice(0, 3).map(singleTranslationText).every(Boolean)).toBe(true);
        expect(paragraphs.slice(3).map(singleTranslationText)).toEqual(['', '', '']);
        document.dispatchEvent(new window.Event('scroll'));
        await vi.advanceTimersByTimeAsync(118);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requests.mock.calls[1]![0]).toHaveLength(3);
        await finishScheduledWork();
    });

    it('根预取区内段落变成可见时，滚动事件独立唤醒，不依赖第二次入视口回调', async () => {
        document.body.innerHTML = '<p>Already observed near the viewport.</p>';
        const element = document.querySelector<HTMLElement>('p')!;
        setLayoutBox(element, 600, 80);
        const move = setViewportRect(element, 850);
        runtime.candidates = [{element, kind: 'content', reason: 'paragraph'}];
        Object.defineProperty(window, 'innerHeight', {configurable: true, value: 600});
        autoTranslateEnglishPage();
        document.dispatchEvent(new window.Event('scroll'));
        await vi.advanceTimersByTimeAsync(50);
        const observer = TestIntersectionObserver.instances[0]!;
        observer.emit(element, true);
        await vi.advanceTimersByTimeAsync(71);
        expect(runtime.requests).not.toHaveBeenCalled();
        move(100);
        document.dispatchEvent(new window.Event('scroll'));
        await vi.advanceTimersByTimeAsync(121);
        expect(runtime.requests).toHaveBeenCalledOnce();
        expect(singleTranslationText(element)).toContain('译:');
    });

    it('滚动派发定时器到期前恢复会话不请求，重译仍可用，旧响应不能回写', async () => {
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<p>A reading request with a late response.</p>';
        const element = document.querySelector<HTMLElement>('p')!;
        setLayoutBox(element, 600, 80); setViewportRect(element, 100);
        runtime.candidates = [{element, kind: 'content', reason: 'paragraph'}];
        autoTranslateEnglishPage();
        document.dispatchEvent(new window.Event('scroll'));
        await vi.advanceTimersByTimeAsync(60);
        restoreOriginalContent();
        await vi.advanceTimersByTimeAsync(300);
        expect(runtime.requests).not.toHaveBeenCalled();
        const late = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => late.promise);
        autoTranslateEnglishPage();
        document.dispatchEvent(new window.Event('scroll'));
        await vi.advanceTimersByTimeAsync(121);
        expect(runtime.requests).toHaveBeenCalledOnce();
        restoreOriginalContent();
        runtime.config.to = 'fr';
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(60);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        late.resolve(['Late old Chinese result']);
        await finishScheduledWork();
        expect(singleTranslationText(element)).toBe('译:A reading request with a late response.');
        expect(runtime.requestOptions.at(-1)?.targetLanguage).toBe('fr');
        expect(element.textContent).not.toContain('Late old');
    });

    it("全文滚动期间无可读视口布局的候选仍等空闲后派发", async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = "all";
        runtime.config.maxConcurrentTranslations = 1;
        document.body.innerHTML = '<p id="first">First visible post.</p><p id="second">Second visible post.</p>';
        const candidates = Array.from(document.querySelectorAll<HTMLElement>("p"));
        candidates.forEach((candidate) => setLayoutBox(candidate, 620, 96));
        runtime.candidates = candidates.map((element) => ({
            element,
            kind: "content" as const,
            reason: "x-post-text",
            adapterId: "x",
        }));

        const firstRequest = deferred<string[]>();
        const secondRequest = deferred<string[]>();
        runtime.requests
            .mockImplementationOnce(() => firstRequest.promise)
            .mockImplementationOnce(() => secondRequest.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(51);
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        document.dispatchEvent(new window.Event("scroll"));
        firstRequest.resolve(["译:First visible post."]);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(220);
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        secondRequest.resolve(["译:Second visible post."]);
        await finishScheduledWork();

        expect(candidates.map((candidate) => candidate.querySelectorAll(".fluent-read-bilingual-content").length))
            .toEqual([1, 1]);
    });

    it.each([
        {location: '可见正文', top: 0, compensate: false},
        {location: '视口上方', top: -120, compensate: true},
    ])("插入 $location 的全文译文只补偿屏外变化", async ({top, compensate}) => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = "all";
        document.body.innerHTML = '<p id="target">A translated post changes layout.</p><p id="anchor">The reader anchor must stay still.</p>';
        const target = document.querySelector<HTMLElement>("#target")!;
        const anchor = document.querySelector<HTMLElement>("#anchor")!;
        setLayoutBox(target, 620, 96);
        Object.defineProperty(window, 'scrollY', {configurable: true, value: 250});
        Object.defineProperty(target, 'getBoundingClientRect', {
            configurable: true,
            value: () => ({width: 620, height: 96, top, bottom: top + 96, left: 0, right: 620, x: 0, y: top}),
        });
        let anchorRectReads = 0;
        Object.defineProperty(anchor, "getBoundingClientRect", {
            configurable: true,
            value: () => {
                anchorRectReads += 1;
                const top = anchorRectReads % 2 === 1 ? 420 : 452;
                return {width: 620, height: 96, top, right: 620, bottom: top + 96, left: 0, x: 0, y: top};
            },
        });
        Object.defineProperty(document, "elementFromPoint", {
            configurable: true,
            value: () => anchor,
        });
        const scrollBy = vi.fn();
        Object.defineProperty(window, "scrollBy", {configurable: true, value: scrollBy});
        runtime.candidates = [{element: target, kind: "content", reason: "x-post-text", adapterId: "x"}];

        autoTranslateEnglishPage();
        await finishScheduledWork();

        expect(target.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
        if (compensate) expect(scrollBy).toHaveBeenCalledWith(0, 32);
        else expect(scrollBy).not.toHaveBeenCalled();
    });

    it("已译 prose 原子重放 MathJax/code 等输出骨架，外层 source 变化才重新请求", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = `
            <p id="prose">
                <span id="lead">Readable prose before protected renderers. </span>
                <span id="math-v2-root" class="MathJax_Display"><span id="math-v2">x + y</span></span>
                <mjx-container id="math-v3-root"><span id="math-v3">a = b</span></mjx-container>
                <span id="katex-root" class="katex"><span id="katex">c = d</span></span>
                <code id="code">const answer = 42;</code>
                <span id="translate-no" translate="no">Do not translate</span>
                <span id="notranslate" class="notranslate">Keep original</span>
                <span id="tail"> Readable prose after protected renderers.</span>
            </p>
        `;
        const paragraph = document.querySelector<HTMLElement>("#prose")!;
        const lead = document.querySelector<HTMLElement>("#lead")!;
        const protectedChurnHosts = [
            "#math-v2", "#math-v3", "#katex", "#code", "#translate-no", "#notranslate",
        ].map((selector) => document.querySelector<HTMLElement>(selector)!);
        const protectedAttributeRoots = [
            "#math-v2-root", "#math-v3-root", "#katex-root", "#code", "#translate-no", "#notranslate",
        ].map((selector) => document.querySelector<HTMLElement>(selector)!);
        setLayoutBox(paragraph, 700, 140);
        runtime.candidates = [{element: paragraph, kind: "content", reason: "paragraph"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const visibilityObserver = TestIntersectionObserver.instances[0]!;
        visibilityObserver.emit(paragraph, true);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        const firstWrapper = paragraph.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        expect(firstWrapper?.isConnected).toBe(true);
        expect(paragraph.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);

        const records: MutationRecord[] = [];
        for (const [index, host] of protectedChurnHosts.entries()) {
            const text = host.firstChild as Text;
            text.nodeValue = `host churn ${index}`;
            records.push({
                type: "characterData",
                target: text,
                addedNodes: [] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            } as unknown as MutationRecord);
            const renderedChild = document.createElement("span");
            renderedChild.textContent = `rendered ${index}`;
            host.appendChild(renderedChild);
            records.push({
                type: "childList",
                target: host,
                addedNodes: [renderedChild] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            } as unknown as MutationRecord);
        }
        for (const [index, root] of protectedAttributeRoots.entries()) {
            root.setAttribute("style", `--render-pass: ${index}`);
            records.push({
                type: "attributes",
                target: root,
                attributeName: "style",
                addedNodes: [] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            } as unknown as MutationRecord);
        }
        TestMutationObserver.instances.at(-1)!.emit(records);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(firstWrapper.isConnected).toBe(true);
        expect(paragraph.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);

        lead.firstChild!.nodeValue = "Updated readable prose before protected renderers. ";
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "characterData",
            target: lead.firstChild!,
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await vi.advanceTimersByTimeAsync(50);
        visibilityObserver.emit(paragraph, true);
        await finishScheduledWork();

        // 安静窗口结束后模拟浏览器对重新观察的锚点派发 IO。
        visibilityObserver.emit(paragraph, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(firstWrapper.isConnected).toBe(false);
        expect(paragraph.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
    });

    it("离屏 MathJax 与同槽链接骨架原子刷新 wrapper，真实 prose 变化仍重启", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = `
            <p id="prose">
                <span id="lead">Perspective projection prose stays translatable. </span>
                <span id="preview" class="MathJax_Preview">FORMULA_PREVIEW_SECRET</span>
                <script id="tex" type="math/tex; mode=display">FORMULA_TEX_SECRET</script>
                <span id="tail"> The explanation continues around the equation.</span>
                <a id="reference" href="/before">Stable reference text</a>
            </p>
        `;
        const paragraph = document.querySelector<HTMLElement>("#prose")!;
        const lead = document.querySelector<HTMLElement>("#lead")!;
        const preview = document.querySelector<HTMLElement>("#preview")!;
        const reference = document.querySelector<HTMLAnchorElement>("#reference")!;
        setLayoutBox(paragraph, 750, 338);
        runtime.candidates = [{element: paragraph, kind: "content", reason: "paragraph"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const visibilityObserver = TestIntersectionObserver.instances[0]!;
        const mutationObserver = TestMutationObserver.instances.at(-1)!;
        visibilityObserver.emit(paragraph, true);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(runtime.requests.mock.calls[0]![0].join(" ")).not.toMatch(
            /FORMULA_PREVIEW_SECRET|FORMULA_TEX_SECRET/u,
        );
        const firstWrapper = paragraph.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        expect(firstWrapper.isConnected).toBe(true);

        // 候选已离开 IO。MathJax v2 会先在直属 P 边界插入未分类、脱离文档的 staging span，
        // 再替换为受保护的 Display/MathJax 树，同时保留 TeX 来源 script；不能依赖第二次
        // 正向 IO 事件修复丢失的 wrapper。
        visibilityObserver.emit(paragraph, false);
        const staging = document.createElement("span");
        preview.replaceWith(staging);
        const display = document.createElement("span");
        display.className = "MathJax_Display";
        const renderedMath = document.createElement("span");
        renderedMath.className = "MathJax";
        renderedMath.textContent = "FORMULA_RENDERED_SECRET";
        display.append(renderedMath);
        staging.replaceWith(display);
        mutationObserver.emit([
            {
                type: "childList",
                target: paragraph,
                addedNodes: [staging] as unknown as NodeList,
                removedNodes: [preview] as unknown as NodeList,
            } as unknown as MutationRecord,
            {
                type: "childList",
                target: paragraph,
                addedNodes: [display] as unknown as NodeList,
                removedNodes: [staging] as unknown as NodeList,
            } as unknown as MutationRecord,
            {
                type: "childList",
                target: display,
                addedNodes: [renderedMath] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            } as unknown as MutationRecord,
        ]);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(firstWrapper.isConnected).toBe(true);
        expect(paragraph.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);

        // 真实原文编辑沿用现有重启路径；惰性全文调度仍等待可见性，重新进入后只请求一次
        // 新 payload，并继续排除 renderer 内容。
        lead.firstChild!.nodeValue = "Updated perspective projection prose must be translated. ";
        mutationObserver.emit([{
            type: "characterData",
            target: lead.firstChild!,
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(firstWrapper.isConnected).toBe(false);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        visibilityObserver.emit(paragraph, true);
        await finishScheduledWork();
        // 安静窗口结束后模拟浏览器对重新观察的锚点派发 IO。
        visibilityObserver.emit(paragraph, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requests.mock.calls[1]![0].join(" ")).toContain(
            "Updated perspective projection prose must be translated.",
        );
        expect(runtime.requests.mock.calls[1]![0].join(" ")).not.toMatch(
            /FORMULA_RENDERED_SECRET|FORMULA_TEX_SECRET/u,
        );

        // 用同文本替换行内链接会刷新安全输出骨架，但 provider 槽未变，因此保留
        // wrapper identity 且不出现 source-only 帧。
        const secondWrapper = paragraph.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        const secondState = getTranslationState(paragraph)!;
        const secondSignature = secondState.sourceStructureSignature;
        const replacementReference = document.createElement("a");
        replacementReference.id = "reference-next";
        replacementReference.href = "/after";
        replacementReference.textContent = reference.textContent;
        reference.replaceWith(replacementReference);
        mutationObserver.emit([{
            type: "childList",
            target: paragraph,
            addedNodes: [replacementReference] as unknown as NodeList,
            removedNodes: [reference] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();

        expect(secondWrapper.isConnected).toBe(true);
        expect(getTranslationState(paragraph)).toBe(secondState);
        expect(secondState.sourceStructureSignature).not.toBe(secondSignature);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        visibilityObserver.emit(paragraph, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
    });

    it("宿主篡改译文 wrapper 后以会话缓存的可信结果恢复", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="prose">Host prose remains authoritative.</p>';
        const paragraph = document.querySelector<HTMLElement>("#prose")!;
        setLayoutBox(paragraph, 620, 90);
        runtime.candidates = [{element: paragraph, kind: "content", reason: "paragraph"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const visibilityObserver = TestIntersectionObserver.instances[0]!;
        visibilityObserver.emit(paragraph, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        const firstWrapper = paragraph.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        const translatedText = firstWrapper.firstChild as Text;
        translatedText.nodeValue = "Host overwrote the extension translation.";
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "characterData",
            target: translatedText,
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await vi.advanceTimersByTimeAsync(50);
        visibilityObserver.emit(paragraph, true);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(firstWrapper.isConnected).toBe(false);
        expect(paragraph.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
        expect(paragraph.textContent).toContain("译:Host prose remains authoritative.");
    });

    it("全文 childList 用篡改 clone 替换当前 wrapper 时 callback 内恢复可信译文", async () => {
        runtime.config.display = 1;
        const source = "A forged wrapper clone must never become the current translation.";
        document.body.innerHTML = `<p id="clone-tamper-owner">${source}</p>`;
        const owner = document.querySelector<HTMLElement>("#clone-tamper-owner")!;
        setLayoutBox(owner, 620, 90);
        runtime.candidates = [{element: owner, kind: "content", reason: "paragraph"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(owner, true);
        await finishScheduledWork();

        const state = getTranslationState(owner)!;
        const wrapper = owner.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        const forged = wrapper.cloneNode(true) as HTMLElement;
        forged.textContent = "Host-forged translation.";
        wrapper.replaceWith(forged);
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "childList",
            target: owner,
            addedNodes: [forged] as unknown as NodeList,
            removedNodes: [wrapper] as unknown as NodeList,
        } as unknown as MutationRecord]);

        const current = owner.querySelector<HTMLElement>(".fluent-read-bilingual-content");
        expect(forged.isConnected).toBe(false);
        expect(owner.textContent).not.toContain("Host-forged translation.");
        expect(owner.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
        expect(current?.textContent).toBe(`译:${source}`);
        expect(getTranslationState(owner)).toBe(state);
        expect(state.bilingualContent).toBe(current);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it.each(["class", "style", "lang", "dir", "translate"] as const)(
        "wrapper 的 %s 属性被宿主篡改后不会误判为当前工件",
        async (attributeName) => {
            runtime.config.display = 1;
            document.body.innerHTML = '<p id="attribute-owner">Wrapper attributes stay authoritative.</p>';
            const paragraph = document.querySelector<HTMLElement>("#attribute-owner")!;
            setLayoutBox(paragraph, 620, 90);
            runtime.candidates = [{element: paragraph, kind: "content", reason: "paragraph"}];

            autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(50);
            const visibilityObserver = TestIntersectionObserver.instances[0]!;
            visibilityObserver.emit(paragraph, true);
            await finishScheduledWork();
            const wrapper = paragraph.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;

            const values = {
                class: wrapper.className + " site-tampered",
                style: "opacity: 0.5",
                lang: "ja",
                dir: "rtl",
                translate: "yes",
            };
            wrapper.setAttribute(attributeName, values[attributeName]);
            TestMutationObserver.instances.at(-1)!.emit([{
                type: "attributes",
                target: wrapper,
                attributeName,
                addedNodes: [] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            } as unknown as MutationRecord]);
            await finishScheduledWork();
            visibilityObserver.emit(paragraph, true);
            await finishScheduledWork();

            expect(runtime.requests).toHaveBeenCalledTimes(1);
            expect(wrapper.isConnected).toBe(attributeName === "class");
            if (attributeName === "class") {
                expect(wrapper.classList.contains("site-tampered")).toBe(true);
            }
            expect(paragraph.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
            expect(getTranslationState(paragraph)?.phase).toBe("translated");
        },
    );

    it.each(["element", "text"] as const)(
        "宿主向译文 wrapper append %s 后以会话缓存的可信结果恢复",
        async (kind) => {
            runtime.config.display = 1;
            document.body.innerHTML = '<p id="prose">Host prose remains authoritative.</p>';
            const paragraph = document.querySelector<HTMLElement>("#prose")!;
            setLayoutBox(paragraph, 620, 90);
            runtime.candidates = [{element: paragraph, kind: "content", reason: "paragraph"}];

            autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(50);
            const visibilityObserver = TestIntersectionObserver.instances[0]!;
            visibilityObserver.emit(paragraph, true);
            await finishScheduledWork();
            expect(runtime.requests).toHaveBeenCalledTimes(1);

            const firstWrapper = paragraph.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
            const mutationObserver = TestMutationObserver.instances.at(-1)!;

            // MutationObserver 会异步送达扩展自身的 wrapper 插入；快照完整时必须保持 no-op。
            mutationObserver.emit([{
                type: "childList",
                target: paragraph,
                addedNodes: [firstWrapper] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            } as unknown as MutationRecord]);
            await finishScheduledWork();
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            expect(firstWrapper.isConnected).toBe(true);

            const appended = kind === "element"
                ? document.createElement("span")
                : document.createTextNode("Host appended translation text.");
            if (appended.nodeType === 1) appended.textContent = "Host appended translation element.";
            firstWrapper.appendChild(appended);
            mutationObserver.emit([{
                type: "childList",
                target: firstWrapper,
                addedNodes: [appended] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            } as unknown as MutationRecord]);
            await vi.advanceTimersByTimeAsync(50);
            visibilityObserver.emit(paragraph, true);
            await finishScheduledWork();

            expect(runtime.requests).toHaveBeenCalledTimes(1);
            expect(firstWrapper.isConnected).toBe(false);
            expect(paragraph.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
        },
    );

    it("普通后代新增 translate=no 后重建整块译文并排除受保护文本", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = `
            <p id="prose">
                <span>Readable prefix. </span>
                <span id="dynamic">This text becomes protected.</span>
                <span> Readable suffix.</span>
            </p>
        `;
        const paragraph = document.querySelector<HTMLElement>("#prose")!;
        const dynamic = document.querySelector<HTMLElement>("#dynamic")!;
        setLayoutBox(paragraph, 620, 90);
        runtime.candidates = [{element: paragraph, kind: "content", reason: "paragraph"}];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const visibilityObserver = TestIntersectionObserver.instances[0]!;
        visibilityObserver.emit(paragraph, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(runtime.requests.mock.calls[0]![0].join(" ")).toContain("This text becomes protected.");

        const firstWrapper = paragraph.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        dynamic.setAttribute("translate", "no");
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "attributes",
            target: dynamic,
            attributeName: "translate",
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await vi.advanceTimersByTimeAsync(50);
        visibilityObserver.emit(paragraph, true);
        await finishScheduledWork();

        // 安静窗口结束后模拟浏览器对重新观察的锚点派发 IO。
        visibilityObserver.emit(paragraph, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(firstWrapper.isConnected).toBe(false);
        const refreshedWrapper = paragraph.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        expect(refreshedWrapper).toBeTruthy();
        expect(refreshedWrapper.textContent).toContain("译:Readable prefix.");
        expect(refreshedWrapper.textContent).not.toContain("译:This text becomes protected.");
    });

    it("滑动到已译段落时，骨架属性漂移只重建骨架而不撕下译文", async () => {
        runtime.config.display = 1;
        document.body.innerHTML = '<p id="prose">Read <a href="/guide" title="the guide">the guide</a> now.</p>';
        const paragraph = document.querySelector<HTMLElement>("#prose")!;
        const link = paragraph.querySelector<HTMLElement>("a")!;
        setLayoutBox(paragraph, 600, 90);
        runtime.pointCandidate = {element: paragraph, kind: "content", reason: "paragraph"};
        runtime.candidates = [runtime.pointCandidate];

        handleTranslation(40, 40);
        await finishScheduledWork();
        const wrapper = paragraph.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        expect(wrapper).toBeTruthy();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        // 站点悬停预览会增删源链接的 title：结构签名漂移，但可译文本未变。
        link.removeAttribute("title");

        handleTranslation(42, 42, {continuous: true});
        await finishScheduledWork();

        expect(paragraph.querySelector(".fluent-read-bilingual-content")).toBe(wrapper);
        expect(wrapper.isConnected).toBe(true);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it("provider 空结果的立即重排有上限，source 变化后才开启新 generation", async () => {
        document.body.innerHTML = '<p id="late">Initial prose before hydration.</p>';
        const paragraph = document.querySelector<HTMLElement>("#late")!;
        setLayoutBox(paragraph, 600, 80);
        runtime.candidates = [{element: paragraph, kind: "content", reason: "late-paragraph"}];
        const firstRequest = deferred<string[]>();
        runtime.requests
            .mockImplementationOnce(() => firstRequest.promise)
            .mockImplementation(async () => []);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        const observer = TestIntersectionObserver.instances[0]!;
        observer.emit(paragraph, true);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        // 此 key 在途时重新进入 IO 阈值只能保留一个 pending 唤醒；有界空结果重试完成前，
        // 不得创建会遗忘当前 generation 的 `owned` 任务。
        observer.emit(paragraph, true);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        firstRequest.resolve([]);
        await finishScheduledWork();

        // 初始请求加两次生命周期重试后，第三个可重试结果只保存封顶签名，不得安排第四次请求。
        expect(runtime.requests).toHaveBeenCalledTimes(3);

        paragraph.firstChild!.nodeValue = "Late prose became readable after hydration.";
        runtime.requests.mockImplementation(async (origins) => origins.map((origin) => `译:${origin}`));
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "characterData",
            target: paragraph.firstChild!,
            addedNodes: [] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await vi.advanceTimersByTimeAsync(50);
        expect(observer.observed.has(paragraph)).toBe(true);
        observer.emit(paragraph, true);
        await finishScheduledWork();

        // 安静窗口结束后模拟浏览器对重新观察的锚点派发 IO。
        observer.emit(paragraph, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(4);
        expect(singleTranslationText(paragraph)).toBe("译:Late prose became readable after hydration.");
    });

    it('real core retains every br-separated lyric body after restore and retranslate', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'viewport';
        document.body.innerHTML = '<div class="lyrics">'
            + '<h3>1. First song</h3><br>First readable lyric line.<br>Another French lyric line.<br>'
            + '<h3>2. Second song</h3><br>Second readable lyric line.<br>Another lyric line here.<br>'
            + '<h3>3. Third song</h3><br>Third readable lyric line.<br>One more lyric line.<br>'
            + '</div>';
        const lyrics = document.querySelector<HTMLElement>('.lyrics')!;
        setLayoutBox(lyrics, 600, 700);
        runtime.realCore = new TranslationCandidateCore({url: new URL('http://www.darklyrics.com/lyrics/example.html')});

        const bodyWrapperCounts = () => [...lyrics.querySelectorAll('h3')].map((heading) => {
            let next = heading.nextSibling;
            let count = 0;
            while (next && next.nodeName !== 'H3') {
                if (next.nodeType === 1) {
                    const element = next as Element;
                    count += (element.matches('.fluent-read-bilingual-content') ? 1 : 0)
                        + element.querySelectorAll('.fluent-read-bilingual-content').length;
                }
                next = next.nextSibling;
            }
            return count;
        });

        for (let pass = 0; pass < 2; pass += 1) {
            autoTranslateEnglishPage();
            await finishScheduledWork();
            const observer = TestIntersectionObserver.instances.at(-1)!;
            observer.emit(lyrics, true);
            for (const heading of lyrics.querySelectorAll('h3')) observer.emit(heading, true);
            await finishScheduledWork();
            expect(bodyWrapperCounts(), `pass ${pass + 1}`).toEqual([1, 1, 1]);
            restoreOriginalContent();
            expect(lyrics.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(0);
        }
    });

    it('queues a late lyric body when its shared viewport anchor is already visible', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'viewport';
        replaceGlobal('innerWidth', 1000);
        replaceGlobal('innerHeight', 800);
        document.body.innerHTML = '<div class="lyrics"><h3>First song</h3><br>First lyric line for translation.<br></div>';
        const lyrics = document.querySelector<HTMLElement>('.lyrics')!;
        setLayoutBox(lyrics, 600, 700);
        const moveLyrics = setViewportRect(lyrics, 0, 700);
        runtime.realCore = new TranslationCandidateCore({url: new URL('http://www.darklyrics.com/lyrics/example.html')});

        autoTranslateEnglishPage();
        await finishScheduledWork();
        const observer = TestIntersectionObserver.instances.at(-1)!;
        expect(observer.observed.has(lyrics)).toBe(true);
        observer.emit(lyrics, true);
        await finishScheduledWork();
        expect(lyrics.textContent).toContain('译:First lyric line for translation.');

        const heading = document.createElement('h3');
        heading.textContent = 'Second song';
        const breakBefore = document.createElement('br');
        const source = document.createTextNode('Second lyric line must not wait for another intersection.');
        const breakAfter = document.createElement('br');
        lyrics.append(heading, breakBefore, source, breakAfter);
        TestMutationObserver.instances.at(-1)!.emit([{
            type: 'childList', target: lyrics,
            addedNodes: [heading, breakBefore, source, breakAfter] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();

        expect(lyrics.textContent).toContain('译:Second lyric line must not wait for another intersection.');

        moveLyrics(10_000);
        const thirdHeading = document.createElement('h3');
        thirdHeading.textContent = 'Third song';
        const thirdBreak = document.createElement('br');
        const thirdSource = document.createTextNode('Third lyric must stay queued while offscreen.');
        lyrics.append(thirdHeading, thirdBreak, thirdSource);
        TestMutationObserver.instances.at(-1)!.emit([{
            type: 'childList', target: lyrics,
            addedNodes: [thirdHeading, thirdBreak, thirdSource] as unknown as NodeList,
            removedNodes: [] as unknown as NodeList,
        } as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(lyrics.textContent).not.toContain('译:Third lyric must stay queued while offscreen.');
        moveLyrics(0);
        observer.emit(lyrics, true);
        await finishScheduledWork();
        expect(lyrics.textContent).toContain('译:Third lyric must stay queued while offscreen.');
    });
    it.each(['authentication', 'rate-limit', 'timeout', 'network'] as const)('实际全文 %s 失败可查询脱敏分类，手动重试成功清除', async (kind) => {
        runtime.config.fullPageTranslationMode = 'all'; runtime.config.display = 1;
        document.body.innerHTML = '<p>Controlled diagnostic fixture source.</p>';
        const element = document.querySelector<HTMLElement>('p')!;
        runtime.candidates = [{element, kind: 'content', reason: 'diagnostic-fixture'}];
        runtime.requests.mockRejectedValue(Object.assign(new Error('private text https://private.test/?token=secret'), {kind, retryAfterMs: 1000}));
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(getFullPageTranslationDiagnostic()?.code).toBe(kind);
        expect(JSON.stringify(getFullPageTranslationDiagnostic())).not.toContain('private');
        runtime.requests.mockImplementation(async origins => origins.map(origin => `译:${origin}`));
        expect(runtime.retryCallbacks).toHaveLength(1);
        if (kind === 'rate-limit') {
            const requestCount = runtime.requests.mock.calls.length;
            expect(runFullPageFailureAction(getFullPageTranslationProgress().sessionId, 'retry')).toBe(0);
            expect(runtime.showTranslationRetryWait).toHaveBeenCalledWith(expect.objectContaining({
                code: 'rate-limit', retryAfterMs: expect.any(Number),
            }));
            runtime.retryCallbacks[0]!();
            expect(runtime.requests).toHaveBeenCalledTimes(requestCount);
            await vi.advanceTimersByTimeAsync(1000);
        }
        runtime.retryCallbacks[0]!(); await finishScheduledWork();
        expect(getFullPageTranslationDiagnostic()).toBeUndefined();
        expect(getTranslationToolbarStatus()).toBe('translated');
    });
    it.each([
        {display: 0, unchanged: false}, {display: 1, unchanged: false},
        {display: 0, unchanged: true}, {display: 1, unchanged: true},
    ])('部分失败后其他段成功不丢失准确分类，最后失败恢复才清除（display=$display unchanged=$unchanged）', async ({display, unchanged}) => {
        runtime.config.fullPageTranslationMode = 'all'; runtime.config.display = display;
        document.body.innerHTML = '<p>Failure owner source.</p><p>Independent successful source.</p>';
        const [failedOwner, successfulOwner] = Array.from(document.querySelectorAll<HTMLElement>('p'));
        runtime.candidates = [failedOwner!, successfulOwner!].map(element => ({element, kind: 'content', reason: 'mixed-diagnostic-outcomes'}));
        const independent = deferred<string[]>();
        runtime.requests.mockImplementation(async origins => {
            if (origins[0]!.includes('Failure owner')) throw Object.assign(new Error('safe fixture'), {kind: 'authentication'});
            return independent.promise;
        });
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(getFullPageTranslationDiagnostic()?.code).toBe('authentication');
        independent.resolve([unchanged ? 'Independent successful source.' : '译:Independent successful source.']);
        await finishScheduledWork();
        expect(getFullPageTranslationProgress().failed).toBe(1);
        expect(getTranslationToolbarStatus()).toBe('error');
        expect(getFullPageTranslationDiagnostic()?.code).toBe('authentication');
        runtime.requests.mockImplementation(async origins => origins.map(origin => `译:${origin}`));
        runtime.retryCallbacks[0]!(); await finishScheduledWork();
        expect(getFullPageTranslationProgress().failed).toBe(0);
        expect(getFullPageTranslationDiagnostic()).toBeUndefined();
        expect(getTranslationToolbarStatus()).toBe('translated');
    });
    it('最近失败修复后恢复较早仍失败段的分类，且恢复原文清除最后故障', async () => {
        runtime.config.fullPageTranslationMode = 'all'; runtime.config.display = 1;
        document.body.innerHTML = '<p>Earlier authentication source.</p><p>Later timeout source.</p>';
        const [earlier, later] = Array.from(document.querySelectorAll<HTMLElement>('p'));
        runtime.candidates = [earlier!, later!].map(element => ({element, kind: 'content', reason: 'diagnostic-owner-recovery'}));
        const timeout = deferred<string[]>();
        runtime.requests.mockImplementation(async origins => {
            if (origins[0]!.includes('Earlier')) throw Object.assign(new Error('fixture'), {kind: 'authentication'});
            return timeout.promise;
        });
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(getFullPageTranslationDiagnostic()?.code).toBe('authentication');
        timeout.reject(Object.assign(new Error('fixture'), {kind: 'timeout'})); await finishScheduledWork();
        expect(getFullPageTranslationDiagnostic()?.code).toBe('timeout');
        runtime.requests.mockImplementation(async origins => origins.map(origin => `译:${origin}`));
        runtime.retryCallbacks[1]!(); await finishScheduledWork();
        expect(getFullPageTranslationDiagnostic()?.code).toBe('authentication');
        restoreTranslationOwner(earlier!); await finishScheduledWork();
        expect(getFullPageTranslationDiagnostic()).toBeUndefined();
    });
    it('完整根发现为空才标记无正文；迟到离屏候选清除该诊断，同目标语言候选归因为 same-target-language', async () => {
        Object.defineProperty(document, 'readyState', {configurable: true, value: 'complete'});
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(getFullPageTranslationDiagnostic()?.code).toBe('no-content');
        document.body.innerHTML = '<p>Late offscreen paragraph.</p>';
        const element = document.querySelector<HTMLElement>('p')!;
        setLayoutBox(element, 600, 80); setViewportRect(element, 20_000);
        runtime.candidates = [{element, kind: 'content', reason: 'late-offscreen'}];
        TestMutationObserver.instances[0]!.emit([{type: 'childList', target: document.body,
            addedNodes: [element], removedNodes: []} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();
        expect(getFullPageTranslationDiagnostic()).toBeUndefined();
        restoreOriginalContent(); runtime.clearlyTargetLanguage.mockReturnValue(true);
        runtime.config.fullPageTranslationMode = 'all';
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();
        expect(getFullPageTranslationDiagnostic()?.code).toBe('same-target-language');
    });
    it('全文与悬浮同语种跳过提示点击一键切换后立即持久化目标语言并重新翻译', async () => {
        Object.defineProperty(document, 'readyState', {configurable: true, value: 'complete'});
        runtime.config.to = 'en';
        runtime.config.uiLanguage = 'zh-CN';
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.display = 1;
        document.body.innerHTML = '<p>This English article matches the target language.</p>';
        const element = document.querySelector<HTMLElement>('p')!;
        setLayoutBox(element, 600, 80);
        runtime.candidates = [{element, kind: 'content', reason: 'same-language-switch-e2e'}];
        runtime.clearlyTargetLanguage.mockImplementation((_origin: string, target: string) => target === 'en');
        runtime.requests.mockImplementation(async origins => origins.map(origin => `译:${origin}`));

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(500);
        await Promise.resolve();
        expect(runtime.requests).not.toHaveBeenCalled();
        expect(getFullPageTranslationDiagnostic()?.code).toBe('same-target-language');
        expect(document.querySelector<HTMLElement>('#fluent-read-page-notice-host')).toBeNull();

        restoreOriginalContent();
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(500);
        await Promise.resolve();
        expect(runtime.requests).not.toHaveBeenCalled();
        expect(getFullPageTranslationDiagnostic()?.code).toBe('same-target-language');

        const noticeHost = document.querySelector<HTMLElement>('#fluent-read-page-notice-host');
        const switchButton = noticeHost?.shadowRoot?.querySelector<HTMLButtonElement>('button.notice-action');
        expect(switchButton).not.toBeNull();
        switchButton!.click();
        await finishScheduledWork();

        expect(runtime.config.to).toBe('zh-Hans');
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(element.textContent).toContain('译:This English article matches the target language.');
        expect(getFullPageTranslationDiagnostic()).toBeUndefined();

        restoreOriginalContent();
        runtime.requests.mockClear();
        runtime.config.to = 'en';
        runtime.pointCandidate = {element, kind: 'content', reason: 'same-language-hover-e2e'};
        for (let i = 0; i < 3; i += 1) {
            handleTranslation(10, 10);
            await vi.advanceTimersByTimeAsync(500);
            await Promise.resolve();
        }
        expect(runtime.requests).not.toHaveBeenCalled();
        const hoverHost = document.querySelector<HTMLElement>('#fluent-read-page-notice-host');
        const hoverSwitch = hoverHost?.shadowRoot?.querySelector<HTMLButtonElement>('button.notice-action');
        expect(hoverSwitch).not.toBeNull();
        hoverSwitch!.click();
        await finishScheduledWork();

        expect(runtime.config.to).toBe('zh-Hans');
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(element.textContent).toContain('译:This English article matches the target language.');
    });
    it('混合语种页面初扫中尚有离屏英文候选等待可见性时，跳过中文界面文本绝不误报同语种', async () => {
        Object.defineProperty(document, 'readyState', {configurable: true, value: 'complete'});
        runtime.config.to = 'zh-Hans';
        runtime.config.uiLanguage = 'zh-CN';
        runtime.config.fullPageTranslationMode = 'viewport';
        runtime.config.eagerTranslationCharacters = 0;
        runtime.config.display = 1;
        document.body.innerHTML = '<nav id="chrome">主页</nav><article id="tweet">English post waiting for viewport.</article>';
        const chrome = document.querySelector<HTMLElement>('#chrome')!;
        const tweet = document.querySelector<HTMLElement>('#tweet')!;
        setLayoutBox(chrome, 120, 32);
        setLayoutBox(tweet, 600, 80);
        setViewportRect(chrome, 20);
        setViewportRect(tweet, 20_000);
        runtime.candidates = [
            {element: chrome, kind: 'content', reason: 'chinese-chrome'},
            {element: tweet, kind: 'content', reason: 'english-tweet'},
        ];
        runtime.clearlyTargetLanguage.mockImplementation((origin: string) => origin.includes('主页'));
        runtime.requests.mockImplementation(async origins => origins.map(origin => `译:${origin}`));

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(200);
        await Promise.resolve();
        // 仅中文界面文本先进入视口并被同步跳过，英文推文仍在等待 IntersectionObserver
        TestIntersectionObserver.instances[0]!.emit(chrome, true);
        await vi.advanceTimersByTimeAsync(200);
        await Promise.resolve();
        expect(getFullPageTranslationDiagnostic()).toBeUndefined();
        expect(document.querySelector<HTMLElement>('#fluent-read-page-notice-host')).toBeNull();

        // 英文推文随后进入视口并成功译出，全程无同语种误报
        TestIntersectionObserver.instances[0]!.emit(tweet, true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(tweet.textContent).toContain('译:English post waiting for viewport.');
        expect(getFullPageTranslationDiagnostic()).toBeUndefined();
        expect(document.querySelector<HTMLElement>('#fluent-read-page-notice-host')).toBeNull();
    });
    it('SPA 路由切换（如媒体灯箱跳转）将活跃会话标为 routeDriven 并重置连击，不再重复弹出同语种提示', async () => {
        Object.defineProperty(document, 'readyState', {configurable: true, value: 'complete'});
        runtime.config.to = 'zh-Hans';
        runtime.config.uiLanguage = 'zh-CN';
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<p id="zh">当前页面已是简体中文内容。</p>';
        const zh = document.querySelector<HTMLElement>('#zh')!;
        setLayoutBox(zh, 600, 80);
        runtime.candidates = [{element: zh, kind: 'content', reason: 'same-language-route'}];
        runtime.clearlyTargetLanguage.mockReturnValue(true);

        // 首次手动尝试记录 1 次，静默不弹
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(300);
        await Promise.resolve();
        expect(document.querySelector<HTMLElement>('#fluent-read-page-notice-host')).toBeNull();

        // 连续两次 SPA 路由切换均不会把同语种提示弹给用户
        resetFullPageTranslationRouteState();
        await vi.advanceTimersByTimeAsync(300);
        await Promise.resolve();
        expect(document.querySelector<HTMLElement>('#fluent-read-page-notice-host')).toBeNull();

        resetFullPageTranslationRouteState();
        await vi.advanceTimersByTimeAsync(300);
        await Promise.resolve();
        expect(document.querySelector<HTMLElement>('#fluent-read-page-notice-host')).toBeNull();
    });
    it.each([1, 14])('初扫分片先遇到 %i 条导航：给首屏标题让位，久等时先处理已发现项', async count => {
        Object.defineProperty(window, 'innerHeight', {configurable: true, value: 600});
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.maxConcurrentTranslations = 1;
        document.body.innerHTML = `<nav>${Array.from({length: count}, (_, i) => `<p>Menu item ${i}</p>`).join('')}</nav>
            <article><h2>Here is the first news story.</h2></article>`;
        runtime.candidates = Array.from(document.querySelectorAll<HTMLElement>('p,h2'), (element, i) => {
            setLayoutBox(element, 500, 24);
            setViewportRect(element, 25 * i);
            return {element, kind: 'content', reason: 'visible'};
        });
        // 每个发现步骤占一片。长菜单需要超过 160 ms，不能一直空等。
        let clock = 0;
        replaceGlobal('performance', {now: () => clock += 9});
        autoTranslateEnglishPage();
        await finishScheduledWork();
        const ordered = runtime.requests.mock.calls.flatMap(([texts]) => texts);
        expect(ordered[0]).toBe(count === 1 ? 'Here is the first news story.' : 'Menu item 0');
        expect(new Set(ordered).size).toBe(count + 1);
    });

    it.each(['remove', 'replace'] as const)('分片发现期间 %s 文档根不会继续旧扫描或误报无正文，新根仍可翻译', async change => {
        Object.defineProperty(document, 'readyState', {configurable: true, value: 'complete'});
        runtime.config.fullPageTranslationMode = 'all'; runtime.config.display = 1;
        document.body.innerHTML = '<div><span></span><span></span><span></span></div>';
        const previousRoot = document.documentElement;
        const core = new TranslationCandidateCore({url: new URL('https://example.com')}); runtime.realCore = core;
        const discover = core.discoverSteps.bind(core), scans: Array<{root: Node; steps: number; completed: boolean}> = [];
        vi.spyOn(core, 'discoverSteps').mockImplementation(function* (root) {
            const scan = {root, steps: 0, completed: false}; scans.push(scan);
            for (const step of discover(root)) {scan.steps += 1; yield step;}
            scan.completed = true;
        });
        // Deterministic elapsed time yields after a real discovery step; the candidate algorithm is unchanged.
        let clock = 0; replaceGlobal('performance', {now: () => clock += 9});
        autoTranslateEnglishPage(); await vi.advanceTimersByTimeAsync(50);
        const oldScan = scans.find(scan => scan.root === previousRoot)!;
        expect(oldScan).toBeDefined(); expect(oldScan.steps).toBeGreaterThan(0); expect(oldScan.completed).toBe(false);
        expect(getFullPageTranslationDiagnostic()).toBeUndefined(); const previousSteps = oldScan.steps;
        const currentRoot = document.createElement('html'); currentRoot.innerHTML = '<head></head><body><p>A fresh document root contains readable prose after the old discovery tree was disconnected.</p></body>';
        if (change === 'remove') {previousRoot.remove(); document.appendChild(currentRoot);} else previousRoot.replaceWith(currentRoot);
        expect(previousRoot.isConnected).toBe(false); expect(document.documentElement).toBe(currentRoot);
        await finishScheduledWork();
        expect(oldScan.steps).toBe(previousSteps); expect(oldScan.completed).toBe(false); expect(getFullPageTranslationDiagnostic()).toBeUndefined(); expect(runtime.requests).not.toHaveBeenCalled();
        const paragraph = currentRoot.querySelector<HTMLElement>('p')!; setLayoutBox(paragraph, 600, 80);
        resetFullPageTranslationRouteState(); await finishScheduledWork();
        expect(scans.some(scan => scan.root === currentRoot && scan.completed)).toBe(true);
        expect(paragraph.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1); expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(getFullPageTranslationDiagnostic()).toBeUndefined(); expect(getTranslationToolbarStatus()).toBe('translated');
    });

    it.each([{status: 401, kind: 'authentication'}, {status: 429, kind: 'rate-limit'}] as const)('route 后迟到 HTTP$status 不复活故障，新路由无正文证据随新候选清除', async ({status, kind}) => {
        Object.defineProperty(document, 'readyState', {configurable: true, value: 'complete'});
        runtime.config.fullPageTranslationMode = 'all'; runtime.config.display = 1;
        document.body.innerHTML = '<p id="old-owner">The persistent owner belongs to the previous route candidate set.</p>';
        const oldOwner = document.querySelector<HTMLElement>('#old-owner')!; setLayoutBox(oldOwner, 600, 80);
        runtime.candidates = [{element: oldOwner, kind: 'content', reason: 'old-route-diagnostic'}];
        const oldProvider = deferred<string[]>(); runtime.requests.mockReturnValueOnce(oldProvider.promise);
        autoTranslateEnglishPage(); await finishScheduledWork(); expect(runtime.requests).toHaveBeenCalledTimes(1); expect(getTranslationState(oldOwner)?.phase).toBe('loading');
        // Keep the same source node connected: the route epoch, rather than DOM removal, must reject its old failure.
        runtime.candidates = []; resetFullPageTranslationRouteState(); await finishScheduledWork();
        expect(oldOwner.isConnected).toBe(true); expect(getTranslationState(oldOwner)).toBeUndefined(); expect(getFullPageTranslationDiagnostic()?.code).toBe('no-content');
        oldProvider.reject(Object.assign(new Error('Controlled previous route response'), {status, kind, ...(status === 429 ? {retryAfterMs: 2000} : {})}));
        await finishScheduledWork();
        expect(getFullPageTranslationDiagnostic()?.code).toBe('no-content'); expect(getFullPageTranslationDiagnostic()?.retryAfterMs).toBeUndefined();
        expect(getFullPageTranslationProgress().failed).toBe(0); expect(oldOwner.querySelector('.fluent-read-retry-wrapper')).toBeNull(); expect(runtime.requests).toHaveBeenCalledTimes(1);
        const currentOwner = document.createElement('p'); currentOwner.textContent = 'New route content becomes readable after its initial empty candidate scan.'; document.body.appendChild(currentOwner); setLayoutBox(currentOwner, 600, 80);
        runtime.candidates = [{element: currentOwner, kind: 'content', reason: 'new-route-diagnostic'}];
        TestMutationObserver.instances[0]!.emitRegistered([{type: 'childList', target: document.body, addedNodes: [currentOwner], removedNodes: []} as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2); expect(currentOwner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(getFullPageTranslationDiagnostic()).toBeUndefined(); expect(getTranslationToolbarStatus()).toBe('translated'); expect(oldOwner.isConnected).toBe(true);
    });

    it('失败后服务成功返回无需变化结果也清除旧故障，不伪造已展示译文', async () => {
        runtime.config.fullPageTranslationMode = 'all'; runtime.config.display = 1;
        document.body.innerHTML = '<p>Unchanged accepted provider result.</p>';
        const element = document.querySelector<HTMLElement>('p')!;
        runtime.candidates = [{element, kind: 'content', reason: 'unchanged-recovery'}];
        runtime.requests.mockRejectedValue(Object.assign(new Error('old timeout'), {kind: 'timeout'}));
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(getFullPageTranslationDiagnostic()?.code).toBe('timeout');
        runtime.requests.mockImplementation(async origins => [...origins]);
        runtime.retryCallbacks[0]!(); await finishScheduledWork();
        expect(getFullPageTranslationDiagnostic()).toBeUndefined();
        expect(getTranslationToolbarStatus()).toBe('idle');
        expect(element.querySelector('.fluent-read-bilingual-content')).toBeNull();
    });
    it('loading 空文档不提前诊断；恢复和路由切换清除失败，迟到取消请求不能重新写入', async () => {
        Object.defineProperty(document, 'readyState', {configurable: true, value: 'loading'});
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(getFullPageTranslationDiagnostic()).toBeUndefined();
        restoreOriginalContent(); runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<p>Cancelled diagnostic fixture.</p>';
        const element = document.querySelector<HTMLElement>('p')!;
        runtime.candidates = [{element, kind: 'content', reason: 'late-failure'}];
        const request = deferred<string[]>(); runtime.requests.mockReturnValue(request.promise);
        autoTranslateEnglishPage(); await finishScheduledWork(); restoreOriginalContent();
        request.reject(Object.assign(new Error('late private failure'), {kind: 'authentication'}));
        await finishScheduledWork(); expect(getFullPageTranslationDiagnostic()).toBeUndefined();
        runtime.requests.mockRejectedValue(Object.assign(new Error('failure'), {kind: 'timeout'}));
        autoTranslateEnglishPage(); await finishScheduledWork();
        expect(getFullPageTranslationDiagnostic()?.code).toBe('timeout');
        resetFullPageTranslationRouteState(); expect(getFullPageTranslationDiagnostic()).toBeUndefined();
        restoreOriginalContent(); expect(getFullPageTranslationDiagnostic()).toBeUndefined();
    });
    async function fiveFailedParagraphs(concurrency = 1) {
        runtime.config.fullPageTranslationMode = 'all';
        runtime.config.display = 1;
        runtime.config.maxConcurrentTranslations = concurrency;
        document.body.innerHTML = Array.from({length: 5}, (_, index) => `<p>Failure retry source ${index}.</p>`).join('');
        const paragraphs = Array.from(document.querySelectorAll<HTMLElement>('p'));
        runtime.candidates = paragraphs.map(element => ({element, kind: 'content', reason: 'queued-failure-retry'}));
        runtime.requests.mockRejectedValue(new Error('temporarily unavailable'));
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(5);
        expect(getFullPageTranslationProgress()).toMatchObject({running: 0, failed: 5});
        return paragraphs;
    }

    it('五个失败重试遵守单并发，不同步恢复 DOM，重复点击不追加请求', async () => {
        const paragraphs = await fiveFailedParagraphs();
        const states = paragraphs.map(getTranslationState);
        const sessionId = getFullPageTranslationProgress().sessionId;
        const requests: ReturnType<typeof deferred<string[]>>[] = [];
        let active = 0, peak = 0;
        runtime.requests.mockImplementation(() => {
            const request = deferred<string[]>(); requests.push(request);
            active += 1; peak = Math.max(peak, active);
            return request.promise.finally(() => {active -= 1;});
        });
        expect(runFullPageFailureAction(sessionId, 'retry')).toBe(5);
        expect(runFullPageFailureAction(sessionId, 'retry')).toBe(0);
        runtime.retryCallbacks[0]!();
        expect(paragraphs.map(getTranslationState)).toEqual(states);
        expect(runtime.requests).toHaveBeenCalledTimes(5);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(6);
        expect(getFullPageTranslationProgress()).toMatchObject({running: 1, queued: 4, failed: 4});
        for (let index = 0; index < 5; index += 1) {
            expect(requests).toHaveLength(index + 1);
            requests[index]!.resolve([`Successful retry ${index}.`]);
            await finishScheduledWork();
        }
        expect(peak).toBe(1); expect(runtime.requests).toHaveBeenCalledTimes(10);
        expect(getFullPageTranslationProgress()).toMatchObject({running: 0, queued: 0, failed: 0, completed: 5});
    });

    it.each(['queued', 'in-flight'])('单段和批量失败重试在 %s 恢复时撤销尚未派发项', async phase => {
        const paragraphs = await fiveFailedParagraphs();
        const sessionId = getFullPageTranslationProgress().sessionId;
        const request = deferred<string[]>();
        runtime.requests.mockReturnValue(request.promise);
        // 单段回调与面板共享同一队列，因此随后批量点击只接受另外四段。
        runtime.retryCallbacks[0]!();
        expect(runtime.requests).toHaveBeenCalledTimes(5);
        expect(runFullPageFailureAction(sessionId, 'retry')).toBe(4);
        if (phase === 'in-flight') await finishScheduledWork();
        const count = phase === 'in-flight' ? 6 : 5;
        expect(runtime.requests).toHaveBeenCalledTimes(count);
        restoreOriginalContent();
        request.resolve(['Late translation after restore.']);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(count);
        expect(paragraphs.every(node => !getTranslationState(node) && !node.querySelector('[data-fr-translation-owned]'))).toBe(true);
        expect(getFullPageTranslationProgress()).toMatchObject({active: false, running: 0, queued: 0, failed: 0});
        expect(runFullPageFailureAction(sessionId, 'retry')).toBe(0);
    });

    it('批量失败重试在八毫秒派发预算后让出主线程给宿主任务', async () => {
        let elapsed = 0;
        replaceGlobal('performance', {now: () => {elapsed += 10; return elapsed;}});
        await fiveFailedParagraphs(5);
        const sessionId = getFullPageTranslationProgress().sessionId;
        const request = deferred<string[]>(); runtime.requests.mockReturnValue(request.promise);
        expect(runFullPageFailureAction(sessionId, 'retry')).toBe(5);
        let observed = -1;
        window.setTimeout(() => {observed = runtime.requests.mock.calls.length - 5;}, 0);
        await vi.advanceTimersByTimeAsync(0);
        expect(observed).toBe(1);
        restoreOriginalContent(); request.resolve(['Cancelled retry.']); await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(6);
    });
    it('排队重试前局部恢复一段不被旧意图重译，其余四段仍正常完成', async () => {
        const paragraphs = await fiveFailedParagraphs();
        const sessionId = getFullPageTranslationProgress().sessionId;
        runtime.requests.mockImplementation(async origins => origins.map(source => `Successful: ${source}`));
        expect(runFullPageFailureAction(sessionId, 'retry')).toBe(5);
        expect(restoreTranslationOwner(paragraphs[0]!)).toBe(true);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(9);
        expect(getTranslationState(paragraphs[0]!)).toBeUndefined();
        expect(paragraphs[0]!.textContent).toBe('Failure retry source 0.');
        expect(paragraphs.slice(1).every(node => getTranslationState(node)?.phase === 'translated')).toBe(true);
        expect(getFullPageTranslationProgress()).toMatchObject({running: 0, queued: 0, failed: 0, completed: 4});
    });
});

describe("悬停重挂请求与 synthetic 提交回归", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        runtime.candidates = [];
        runtime.pointCandidate = null;
        runtime.requests.mockReset();
        runtime.requests.mockImplementation(async (origins) => origins.map((origin) => `译:${origin}`));
        runtime.requestOptions = [];
        runtime.requestContexts = [];
        runtime.renderOptions = [];
        runtime.parsedSlots = null;
        runtime.nativeBatchEnabled = false;
        runtime.cancelQueue.mockReset();
        runtime.retryCallbacks = [];
        runtime.config.service = "microsoft";
        runtime.config.model = {microsoft: "microsoft-default", freeTranslation: "free-default"};
        runtime.config.customModel = {};
        runtime.config.modelThinking = {};
        runtime.config.from = "en";
        runtime.config.to = "zh";
        runtime.config.pageSourceLanguageOnly = false;
        runtime.config.excludedLanguages = [];
        runtime.config.useCache = true;
        runtime.config.enableAIContext = false;
        runtime.config.enableAIMultiSegment = false;
        runtime.config.nativeBatchTranslationEnabled = {};
        runtime.config.display = 1;
        runtime.config.style = 0;
        runtime.config.fullPageTranslationMode = "viewport";
        runtime.config.translationScope = "content";
        runtime.config.maxConcurrentTranslations = 3;
        runtime.ensureTranslationTruncationLayout.mockClear();
        runtime.clearlyTargetLanguage.mockReset();
        runtime.clearlyTargetLanguage.mockReturnValue(false);
        TestIntersectionObserver.instances = [];
        TestMutationObserver.instances = [];

        const {window, document} = parseHTML("<html><head><title>Lifecycle fixture</title></head><body></body></html>");
        replaceGlobal("window", window);
        replaceGlobal("document", document);
        replaceGlobal("Node", window.Node);
        replaceGlobal("Element", window.Element);
        replaceGlobal("HTMLElement", window.HTMLElement);
        replaceGlobal("Text", window.Text);
        replaceGlobal("ShadowRoot", window.ShadowRoot);
        replaceGlobal("DOMParser", window.DOMParser);
        replaceGlobal("MutationObserver", TestMutationObserver);
        replaceGlobal("IntersectionObserver", TestIntersectionObserver);
        Object.defineProperty(window, "setTimeout", {configurable: true, value: globalThis.setTimeout});
        Object.defineProperty(window, "clearTimeout", {configurable: true, value: globalThis.clearTimeout});
    });

    afterEach(() => {
        restoreOriginalContent();
        vi.clearAllTimers();
        vi.useRealTimers();
        for (const [name, descriptor] of replacedGlobals) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor);
            else Reflect.deleteProperty(globalThis, name);
        }
        replacedGlobals.clear();
    });

    it.each([false, true])('hover continuous=%s 等待期间同槽 owner 改为新原文，旧响应退出后 fresh 手势可立即翻译新 owner', async continuous => {
        const original = 'Alpha paragraph keeps the original reading context while the pointer settles and translation appears only once.';
        const replacement = 'A newly mounted paragraph replaces the original source before the first provider response completes.';
        document.body.innerHTML = `<p id="alpha">${original}</p>`;
        const oldOwner = document.querySelector<HTMLElement>('#alpha')!;
        runtime.pointCandidate = {element: oldOwner, kind: 'content', reason: 'paragraph', scope: 'content'};
        runtime.candidates = [runtime.pointCandidate];
        const oldProvider = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => oldProvider.promise);
        handleTranslation(20, 20, {continuous});
        await waitForRequestCount(1);

        oldOwner.outerHTML = `<p id="alpha">${replacement}</p>`;
        const newOwner = document.querySelector<HTMLElement>('#alpha')!;
        runtime.pointCandidate = {element: newOwner, kind: 'content', reason: 'paragraph', scope: 'content'};
        runtime.candidates = [runtime.pointCandidate];
        await vi.advanceTimersByTimeAsync(180);
        oldProvider.resolve([`旧译:${original}`]);
        await vi.advanceTimersByTimeAsync(470);
        expect(newOwner.textContent).toBe(replacement);
        expect(newOwner.querySelector('.fluent-read-bilingual-content')).toBeNull();
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        handleTranslation(20, 20, {continuous});
        await vi.advanceTimersByTimeAsync(0);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(getTranslationState(newOwner)?.phase).toBe('translated');
        expect(newOwner.textContent).toContain(`译:${replacement}`);
        expect(newOwner.textContent).not.toContain(`旧译:${original}`);
    });

    it('全文会话活跃时，宿主替换后的显式 hover 仍立即使用自己的方案，不转交自动全文安静队列', async () => {
        runtime.config.fullPageTranslationMode = 'all';
        const original = 'An automatic full-page source can be replaced before its provider settles.';
        const replacement = 'The user explicitly chooses an independent hover profile for this new source.';
        document.body.innerHTML = `<p id="alpha">${original}</p>`;
        const oldOwner = document.querySelector<HTMLElement>('#alpha')!;
        setLayoutBox(oldOwner, 620, 96);
        runtime.pointCandidate = {element: oldOwner, kind: 'content', reason: 'paragraph', scope: 'content'};
        runtime.candidates = [runtime.pointCandidate];
        const oldProvider = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => oldProvider.promise);
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(51);
        await waitForRequestCount(1);

        oldOwner.outerHTML = `<p id="alpha">${replacement}</p>`;
        const newOwner = document.querySelector<HTMLElement>('#alpha')!;
        setLayoutBox(newOwner, 620, 96);
        runtime.pointCandidate = {element: newOwner, kind: 'content', reason: 'paragraph', scope: 'content'};
        runtime.candidates = [runtime.pointCandidate];
        oldProvider.resolve([`旧译:${original}`]);
        await vi.advanceTimersByTimeAsync(650);

        handleTranslation(20, 20, {continuous: true, profileId: 'new-source-profile',
            service: 'freeTranslation', model: 'independent-model', targetLanguage: 'ja'});
        await vi.advanceTimersByTimeAsync(0);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(runtime.requestOptions.at(-1)).toMatchObject({serviceOverride: 'freeTranslation', modelOverride: 'independent-model', targetLanguage: 'ja'});
        expect(newOwner.querySelector('.fluent-read-bilingual-content')?.getAttribute('lang')).toBe('ja');
        expect(isFullPageTranslationActive()).toBe(true);
    });

    it("hover waiter 退出后刚结算的结果在固定 250ms 重挂窗口内复用，过期与 reset 后失效", async () => {
        const source = "A hover owner can disappear while its provider request settles.";
        const snapshot = translationSnapshot({service: "custom-provider", model: "hover-model"});
        const firstProvider = deferred<string[]>();
        runtime.requests
            .mockImplementationOnce(() => firstProvider.promise)
            .mockImplementation(async (origins) => origins.map((origin) => `新译:${origin}`));
        const session = getHoverTranslationRequestSession();
        const firstOwner = new AbortController();
        const first = translateTextSlots([source], snapshot, firstOwner.signal, undefined, session);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        firstOwner.abort();
        await expect(first).rejects.toMatchObject({name: "AbortError"});
        firstProvider.resolve([`旧译:${source}`]);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // replacement 可能直到 provider resolve 后的下一个 observer/macro task 才建立 waiter。
        await vi.advanceTimersByTimeAsync(0);
        await expect(translateTextSlots([source], snapshot, undefined, undefined, session))
            .resolves.toEqual([`旧译:${source}`]);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(249);
        await expect(translateTextSlots([source], snapshot, undefined, undefined, session))
            .resolves.toEqual([`旧译:${source}`]);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        await expect(translateTextSlots([source], snapshot, undefined, undefined, session))
            .resolves.toEqual([`新译:${source}`]);
        expect(runtime.requests).toHaveBeenCalledTimes(2);

        resetHoverTranslationRequestSession(new Error("route reset"));
        const resetSession = getHoverTranslationRequestSession();
        expect(session.active).toBe(false);
        expect(resetSession).not.toBe(session);
        await expect(translateTextSlots([source], snapshot, undefined, undefined, resetSession))
            .resolves.toEqual([`新译:${source}`]);
        expect(runtime.requests).toHaveBeenCalledTimes(3);
    });

    it("悬浮独立服务优先于网页默认，快捷方案覆盖继续优先", async () => {
        document.body.innerHTML = '<p id="hover-service">Independent hover translation service.</p>';
        const owner = document.querySelector<HTMLElement>('#hover-service')!;
        setLayoutBox(owner, 620, 96);
        runtime.config.display = 1;
        runtime.pointCandidate = {element: owner, kind: 'content', reason: 'test'};
        runtime.candidates = [runtime.pointCandidate];
        runtime.realCore = null;
        runtime.config.hoverTranslationService = 'google';
        try {
            handleTranslation(20, 20);
            await finishScheduledWork();
            expect(runtime.requestOptions.at(-1)).toMatchObject({serviceOverride: 'google'});
            expect(runtime.config.service).toBe('microsoft');
            restoreOriginalContent();
            handleTranslation(20, 20, {service: 'freeTranslation', model: 'profile-model'});
            await finishScheduledWork();
            expect(runtime.requestOptions.at(-1)).toMatchObject({serviceOverride: 'freeTranslation', modelOverride: 'profile-model'});
        } finally { runtime.config.hoverTranslationService = ''; }
    });

    it.each([
        {action: 'route', late: 'resolve'}, {action: 'route', late: 'reject'},
        {action: 'restore', late: 'resolve'}, {action: 'restore', late: 'reject'},
    ] as const)('$action 取消校订初查后接受迟到 $late，新手势不等待旧查询', async ({action, late}) => {
        runtime.config.display = 1;
        runtime.realSourceSnapshots = true;
        Object.assign(runtime.config, {personalCorrectionsEnabled: true});
        replaceGlobal('location', {href: 'https://example.test/article'});
        const source = 'A previous correction lookup must not block a new translation.';
        document.body.innerHTML = `<p id="initial-correction-route">${source}</p>`;
        const owner = document.querySelector<HTMLElement>('#initial-correction-route')!;
        const candidate = {element: owner, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [candidate]; runtime.pointCandidate = candidate;
        const oldLookup = deferred<undefined>();
        const lookup = vi.spyOn(personalCorrectionRuntime, 'lookupPersonalCorrection')
            .mockImplementationOnce(() => oldLookup.promise).mockResolvedValue(undefined);
        try {
            handleTranslation(20, 20, {continuous: true});
            await vi.advanceTimersByTimeAsync(0);
            for (let i = 0; i < 30 && lookup.mock.calls.length === 0; i++) await Promise.resolve();
            expect(lookup).toHaveBeenCalledTimes(1);
            const oldState = getTranslationState(owner)!;
            expect(oldState.phase).toBe('loading');
            expect(runtime.requests).not.toHaveBeenCalled();
            if (action === 'route') resetFullPageTranslationRouteState();
            else restoreOriginalContent();
            for (let i = 0; i < 20; i++) await Promise.resolve();
            handleTranslation(20, 20, {continuous: true});
            await vi.advanceTimersByTimeAsync(0);
            expect(oldState.controller.signal.aborted).toBe(true);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            expect(getTranslationState(owner)?.phase).toBe('translated');
            if (late === 'reject') oldLookup.reject(new Error('late initial correction failure'));
            else oldLookup.resolve(undefined);
            await finishScheduledWork();
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            expect(owner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        } finally { lookup.mockRestore(); oldLookup.resolve(undefined); runtime.realSourceSnapshots = false;
            Object.assign(runtime.config, {personalCorrectionsEnabled: false}); }
    });

    it('开始时会话已取消仍经异步清理，之后的新会话可翻译同一节点', async () => {
        const source = 'An already cancelled session must release its attempted owner.';
        document.body.innerHTML = `<p id="already-cancelled">${source}</p>`;
        const owner = document.querySelector<HTMLElement>('#already-cancelled')!;
        const candidate = {element: owner, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [candidate]; runtime.pointCandidate = candidate;
        const session = getHoverTranslationRequestSession();
        session.requestController.abort();
        await expect(translateTarget(candidate, 'single', true)).resolves.toMatchObject({status: 'stale'});
        expect(getTranslationState(owner)).toBeUndefined();
        expect(getEventListeners(session.requestSignal, 'abort')).toHaveLength(0);
        expect(runtime.requests).not.toHaveBeenCalled();
        resetFullPageTranslationRouteState();
        handleTranslation(20, 20, {continuous: true});
        await vi.advanceTimersByTimeAsync(0);
        expect(getTranslationState(owner)?.phase).toBe('translated');
    });

    it('校订初查同步切换路由时清理节点及监听，并消费迟到拒绝', async () => {
        runtime.config.display = 1;
        runtime.realSourceSnapshots = true;
        Object.assign(runtime.config, {personalCorrectionsEnabled: true});
        replaceGlobal('location', {href: 'https://example.test/article'});
        const source = 'A lookup can synchronously cancel the old translation.';
        document.body.innerHTML = `<p id="sync-cancel-initial">${source}</p>`;
        const owner = document.querySelector<HTMLElement>('#sync-cancel-initial')!;
        const candidate = {element: owner, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [candidate]; runtime.pointCandidate = candidate;
        const oldLookup = deferred<undefined>();
        let oldSignal!: AbortSignal;
        const lookup = vi.spyOn(personalCorrectionRuntime, 'lookupPersonalCorrection')
            .mockImplementationOnce(() => {
                oldSignal = getTranslationState(owner)!.controller.signal;
                resetFullPageTranslationRouteState();
                return oldLookup.promise;
            }).mockResolvedValue(undefined);
        try {
            handleTranslation(20, 20, {continuous: true});
            await vi.advanceTimersByTimeAsync(0);
            for (let i = 0; i < 30 && lookup.mock.calls.length === 0; i++) await Promise.resolve();
            expect(lookup).toHaveBeenCalledTimes(1);
            for (let i = 0; i < 30; i++) await Promise.resolve();
            expect(oldSignal.aborted).toBe(true);
            expect(getTranslationState(owner)).toBeUndefined();
            expect(getEventListeners(oldSignal, 'abort')).toHaveLength(0);
            handleTranslation(20, 20, {continuous: true});
            await vi.advanceTimersByTimeAsync(0);
            expect(getTranslationState(owner)?.phase).toBe('translated');
            oldLookup.reject(new Error('late initial correction rejection'));
            await finishScheduledWork();
            expect(owner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        } finally { lookup.mockRestore(); oldLookup.resolve(undefined); runtime.realSourceSnapshots = false;
            Object.assign(runtime.config, {personalCorrectionsEnabled: false}); }
    });

    it('全文会话路由切换取消挂起的校订初查，原节点由新代请求完成', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        runtime.realSourceSnapshots = true;
        Object.assign(runtime.config, {personalCorrectionsEnabled: true});
        replaceGlobal('location', {href: 'https://example.test/article'});
        const source = 'The page must not wait for the obsolete correction lookup.';
        document.body.innerHTML = `<p id="initial-full-correction-route">${source}</p>`;
        const owner = document.querySelector<HTMLElement>('#initial-full-correction-route')!;
        setLayoutBox(owner, 620, 96);
        runtime.candidates = [{element: owner, kind: 'content', reason: 'paragraph'}];
        const oldLookup = deferred<undefined>();
        const lookup = vi.spyOn(personalCorrectionRuntime, 'lookupPersonalCorrection')
            .mockImplementationOnce(() => oldLookup.promise).mockResolvedValue(undefined);
        try {
            autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(50);
            for (let i = 0; i < 30 && lookup.mock.calls.length === 0; i++) await vi.advanceTimersByTimeAsync(1);
            expect(lookup).toHaveBeenCalledTimes(1);
            const oldState = getTranslationState(owner)!;
            resetFullPageTranslationRouteState();
            await finishScheduledWork();
            expect(oldState.controller.signal.aborted).toBe(true);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            expect(getTranslationState(owner)?.phase).toBe('translated');
            oldLookup.reject(new Error('late initial correction failure'));
            await finishScheduledWork();
            expect(runtime.requests).toHaveBeenCalledTimes(1);
            expect(owner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        } finally { lookup.mockRestore(); oldLookup.resolve(undefined); runtime.realSourceSnapshots = false;
            Object.assign(runtime.config, {personalCorrectionsEnabled: false}); }
    });

    it.each(['route', 'restore'] as const)('%s 取消提交前挂起的校订复验，新手势不等待旧读取', async (action) => {
        runtime.config.display = 1;
        const source = 'The correction lookup must not pin the previous route.';
        document.body.innerHTML = `<p id="correction-route">${source}</p>`;
        const owner = document.querySelector<HTMLElement>('#correction-route')!;
        const candidate = {element: owner, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [candidate]; runtime.pointCandidate = candidate;
        const oldCheck = deferred<boolean>();
        const guard = vi.spyOn(personalCorrectionRuntime, 'personalCorrectionIsCurrent')
            .mockImplementationOnce(() => oldCheck.promise).mockResolvedValue(true);
        try {
            handleTranslation(20, 20, {continuous: true});
            await waitForRequestCount(1);
            for (let i = 0; i < 30 && guard.mock.calls.length === 0; i++) await Promise.resolve();
            expect(guard).toHaveBeenCalledTimes(1);
            const oldState = getTranslationState(owner)!;
            expect(oldState.phase).toBe('loading');
            if (action === 'route') resetFullPageTranslationRouteState();
            else restoreOriginalContent();
            await Promise.resolve(); await Promise.resolve();
            handleTranslation(20, 20, {continuous: true});
            await vi.advanceTimersByTimeAsync(0);
            await Promise.resolve();
            expect(oldState.controller.signal.aborted).toBe(true);
            expect(runtime.requests).toHaveBeenCalledTimes(2);
            expect(getTranslationState(owner)?.phase).toBe('translated');
            oldCheck.resolve(true);
            await finishScheduledWork();
            expect(owner.textContent).toContain(`译:${source}`);
            expect(owner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        } finally { guard.mockRestore(); oldCheck.resolve(true); }
    });

    it('全文会话路由切换时取消挂起的校订复验，原节点由新代请求完成', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        const source = 'The current route must not wait for an obsolete correction check.';
        document.body.innerHTML = `<p id="full-correction-route">${source}</p>`;
        const owner = document.querySelector<HTMLElement>('#full-correction-route')!;
        setLayoutBox(owner, 620, 96);
        runtime.candidates = [{element: owner, kind: 'content', reason: 'paragraph'}];
        const oldCheck = deferred<boolean>();
        const guard = vi.spyOn(personalCorrectionRuntime, 'personalCorrectionIsCurrent')
            .mockImplementationOnce(() => oldCheck.promise).mockResolvedValue(true);
        try {
            autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(50);
            for (let i = 0; i < 30 && guard.mock.calls.length === 0; i++) await vi.advanceTimersByTimeAsync(1);
            expect(guard).toHaveBeenCalledTimes(1);
            const oldState = getTranslationState(owner)!;
            resetFullPageTranslationRouteState();
            await finishScheduledWork();
            expect(oldState.controller.signal.aborted).toBe(true);
            expect(runtime.requests).toHaveBeenCalledTimes(2);
            expect(getTranslationState(owner)?.phase).toBe('translated');
            oldCheck.resolve(true);
            await finishScheduledWork();
            expect(owner.textContent).toContain(`译:${source}`);
            expect(owner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        } finally { guard.mockRestore(); oldCheck.resolve(true); }
    });

    it('校订复验创建时同步切换路由，迟到拒绝被消费且新翻译可完成', async () => {
        runtime.config.display = 1;
        const source = 'A correction check can synchronously invalidate its route.';
        document.body.innerHTML = `<p id="correction-reentrant">${source}</p>`;
        const owner = document.querySelector<HTMLElement>('#correction-reentrant')!;
        const candidate = {element: owner, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [candidate]; runtime.pointCandidate = candidate;
        const oldCheck = deferred<boolean>();
        const guard = vi.spyOn(personalCorrectionRuntime, 'personalCorrectionIsCurrent')
            .mockImplementationOnce(() => { resetFullPageTranslationRouteState(); return oldCheck.promise; })
            .mockResolvedValue(true);
        try {
            handleTranslation(20, 20, {continuous: true});
            await waitForRequestCount(1);
            for (let i = 0; i < 30 && guard.mock.calls.length === 0; i++) await Promise.resolve();
            expect(guard).toHaveBeenCalledTimes(1);
            await Promise.resolve(); await Promise.resolve();
            handleTranslation(20, 20, {continuous: true});
            await vi.advanceTimersByTimeAsync(0);
            expect(runtime.requests).toHaveBeenCalledTimes(2);
            expect(getTranslationState(owner)?.phase).toBe('translated');
            oldCheck.reject(new Error('late correction failure'));
            await finishScheduledWork();
            expect(owner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        } finally { guard.mockRestore(); oldCheck.resolve(true); }
    });

    it('route reset 立即撤销旧路由 loading，旧 provider 未回复时同一 owner 可由新手势翻译', async () => {
        const source = 'A persistent SPA owner must not wait for the previous route provider.';
        document.body.innerHTML = `<p id="route-loading-owner">${source}</p>`;
        const owner = document.querySelector<HTMLElement>('#route-loading-owner')!;
        const candidate = {element: owner, kind: 'content' as const, reason: 'paragraph'};
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;
        const oldProvider = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => oldProvider.promise);

        handleTranslation(20, 20, {continuous: true});
        await waitForRequestCount(1);
        const oldState = getTranslationState(owner)!;
        expect(oldState.phase).toBe('loading');

        resetFullPageTranslationRouteState();
        handleTranslation(20, 20, {continuous: true});
        await vi.advanceTimersByTimeAsync(0);
        await Promise.resolve();
        expect(oldState.controller.signal.aborted).toBe(true);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(getTranslationState(owner)?.phase).toBe('translated');

        oldProvider.resolve(['Late provider from the previous route.']);
        await finishScheduledWork();
        expect(getTranslationState(owner)?.phase).toBe('translated');
        expect(owner.textContent).toContain(`译:${source}`);
        expect(owner.textContent).not.toContain('Late provider from the previous route.');
    });

    it("route reset 后纯 hover 在途结果不得提交，下一代请求仍可正常翻译", async () => {
        runtime.config.display = 1;
        const source = "A hover request from the previous route must not commit.";
        document.body.innerHTML = `<p id="route-hover">${source}</p>`;
        const owner = document.querySelector<HTMLElement>("#route-hover")!;
        const candidate = {element: owner, kind: "content" as const, reason: "paragraph"};
        setLayoutBox(owner, 620, 96);
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;
        const previousRoute = deferred<string[]>();
        runtime.requests
            .mockImplementationOnce(() => previousRoute.promise)
            .mockImplementation(async (origins) => origins.map((origin) => `新译:${origin}`));

        handleTranslation(20, 20, {continuous: true});
        await waitForRequestCount(1);
        expect(getTranslationState(owner)?.phase).toBe("loading");

        resetFullPageTranslationRouteState();
        previousRoute.resolve([`旧译:${source}`]);
        await finishScheduledWork();

        expect(owner.textContent).not.toContain(`旧译:${source}`);
        expect(owner.querySelector(".fluent-read-bilingual-content")).toBeNull();
        expect(owner.querySelector(".fluent-read-retry-wrapper")).toBeNull();

        handleTranslation(20, 20, {continuous: true});
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(getTranslationState(owner)?.phase).toBe("translated");
        expect(owner.textContent).toContain(`新译:${source}`);
    });

    function routeLifecycleFixture() {
        const root = document.documentElement;
        const retry = {owner: root, source: 'Persistent source', kind: 'content' as const,
            reason: 'route-lifecycle', attempts: 3};
        const session: FullPageRouteLifecycleSession = {
            active: true,
            ...createFullPageRequestSessionState(),
            translationSlotCache: new Map(),
            bilingualRemountCapitulations: createBilingualRemountCapitulationRegistry(),
            lifecycleRetries: new WeakMap([[root, retry]]),
            unchangedCandidates: new WeakMap([[root, retry]]),
            activeDiscovery: {root, steps: (function* () { yield {element: root, phase: 'enter' as const}; })()},
            dirtyRoots: new Set([root]),
            dirtyRootsBroadMode: true,
            broadRescanCooldowns: new WeakMap([[root, 1000]]),
            scheduled: new Map([[root, {element: root}]]),
            pending: new Map([[root, {element: root}]]),
            pendingMetadata: new Map([[root, {source: 'Persistent source', queuedAt: 1, sequence: 1}]]),
            modalDirty: false,
        };
        const hooks = {
            observe: vi.fn(),
            rescan: vi.fn(),
            unregisterDisconnectedTarget: vi.fn(),
            publishProgress: vi.fn(),
        };
        return {root, session, hooks};
    }

    it('路由生命周期模块立即取消旧请求、清理旧页判定并仅登记一次文档根重扫', () => {
        const {root, session, hooks} = routeLifecycleFixture();
        const previousController = session.requestController;
        const previousRemount = session.bilingualRemountCapitulations;
        const attempt = new AbortController();
        const release = bindFullPageRequestSessionAttempt(session, attempt);
        resetFullPageRouteSession(session, root, hooks);
        expect(previousController.signal.aborted).toBe(true);
        expect(attempt.signal.aborted).toBe(true);
        expect(session.requestController).not.toBe(previousController);
        expect(session.requestSignal.aborted).toBe(false);
        expect(session.renderCommitGeneration).toBe(1);
        expect(session.bilingualRemountCapitulations).not.toBe(previousRemount);
        expect(session.lifecycleRetries.get(root)).toBeUndefined();
        expect(session.unchangedCandidates.get(root)).toBeUndefined();
        expect(session.activeDiscovery).toBeNull();
        expect(session.dirtyRoots.size).toBe(0);
        expect(session.dirtyRootsBroadMode).toBe(false);
        expect(session.broadRescanCooldowns.get(root)).toBeUndefined();
        expect(session.scheduled.size).toBe(0);
        expect(session.pending.size).toBe(0);
        expect(session.pendingMetadata.size).toBe(0);
        expect(session.modalDirty).toBe(true);
        expect(hooks.publishProgress).toHaveBeenCalledOnce();
        expect(hooks.publishProgress).toHaveBeenCalledWith(session);
        expect(hooks.observe).toHaveBeenCalledOnce();
        expect(hooks.observe).toHaveBeenCalledWith(session, root);
        expect(hooks.rescan).toHaveBeenCalledOnce();
        expect(hooks.rescan).toHaveBeenCalledWith(session, root);
        release();
    });

    it('路由切换时文档根已失踪仍取消旧请求并清理，不向观察或扫描端口传空节点', () => {
        const {session, hooks} = routeLifecycleFixture();
        const previousSignal = session.requestSignal;
        resetFullPageRouteSession(session, null, {observe: hooks.observe, rescan: hooks.rescan});
        expect(previousSignal.aborted).toBe(true);
        expect(session.activeDiscovery).toBeNull();
        expect(session.dirtyRoots.size).toBe(0);
        expect(session.scheduled.size).toBe(0);
        expect(session.pending.size).toBe(0);
        expect(session.pendingMetadata.size).toBe(0);
        expect(session.modalDirty).toBe(true);
        expect(hooks.observe).not.toHaveBeenCalled();
        expect(hooks.rescan).not.toHaveBeenCalled();
    });

    it('失活或缺席的全文会话不能创建下一代请求或重新登记路由扫描', () => {
        const {root, session, hooks} = routeLifecycleFixture();
        const previousController = session.requestController;
        session.active = false;
        resetFullPageRouteSession(session, root, hooks);
        expect(session.requestController).toBe(previousController);
        expect(previousController.signal.aborted).toBe(false);
        expect(session.lifecycleRetries.get(root)?.attempts).toBe(3);
        expect(session.dirtyRoots.size).toBe(1);
        expect(hooks.observe).not.toHaveBeenCalled();
        expect(hooks.rescan).not.toHaveBeenCalled();
        resetFullPageRouteSession(null, root, hooks);
        expect(hooks.observe).not.toHaveBeenCalled();
        expect(hooks.rescan).not.toHaveBeenCalled();
    });

    it('loading 文档和迟到正文仍由同一全文会话观察，重复自动触发不创建第二个会话', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        Object.defineProperty(document, 'readyState', {configurable: true, value: 'loading'});
        autoTranslateEnglishPage();
        autoTranslateEnglishPage();
        expect(isFullPageTranslationActive()).toBe(true);
        expect(TestIntersectionObserver.instances).toHaveLength(1);
        await finishScheduledWork();
        expect(runtime.requests).not.toHaveBeenCalled();

        document.body.innerHTML = '<p id="delayed">An SPA published this paragraph after initialization.</p>';
        const owner = document.querySelector<HTMLElement>('#delayed')!;
        setLayoutBox(owner, 620, 96);
        runtime.candidates = [{element: owner, kind: 'content', reason: 'delayed-spa-content'}];
        TestMutationObserver.instances[0]!.emit([{
            type: 'childList', target: document.body, addedNodes: [owner], removedNodes: [],
        } as unknown as MutationRecord]);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(owner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(owner.textContent).toContain('译:An SPA published this paragraph after initialization.');
        restoreOriginalContent();
        TestMutationObserver.instances[0]!.emit([{
            type: 'childList', target: document.body, addedNodes: [owner], removedNodes: [],
        } as unknown as MutationRecord]);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(owner.textContent).toBe('An SPA published this paragraph after initialization.');
    });

    it('连续 SPA 导航取消同一 owner 的旧请求不会耗尽新页面重试，旧响应晚到不能覆盖新译文', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        const source = 'A persistent paragraph must remain translatable after rapid SPA navigation.';
        document.body.innerHTML = `<p id="rapid-route">${source}</p>`;
        const owner = document.querySelector<HTMLElement>('#rapid-route')!;
        setLayoutBox(owner, 620, 96);
        runtime.candidates = [{element: owner, kind: 'content', reason: 'persistent-spa-owner'}];
        const oldRequests = [deferred<string[]>(), deferred<string[]>(), deferred<string[]>()];
        oldRequests.forEach(request => runtime.requests.mockReturnValueOnce(request.promise));
        runtime.requests.mockResolvedValue(['最新页面译文']);
        autoTranslateEnglishPage();
        await finishScheduledWork();
        await waitForRequestCount(1);

        for (let route = 0; route < 3; route += 1) {
            const previousState = getTranslationState(owner)!;
            resetFullPageTranslationRouteState();
            expect(previousState.controller.signal.aborted).toBe(true);
            await finishScheduledWork();
            await waitForRequestCount(route + 2);
        }
        expect(owner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(owner.textContent).toContain('最新页面译文');
        oldRequests.forEach(request => request.resolve(['过期页面译文']));
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(4);
        expect(owner.textContent).not.toContain('过期页面译文');
        expect(owner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
    });

    it('SPA 路由变化重扫原有 DOM，旧页面无需变更判定不阻止新页面翻译', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        const source = 'The provider accepted an unchanged source on the previous page.';
        document.body.innerHTML = `<p id="route-unchanged">${source}</p>`;
        const owner = document.querySelector<HTMLElement>('#route-unchanged')!;
        setLayoutBox(owner, 620, 96);
        runtime.candidates = [{element: owner, kind: 'content', reason: 'route-unchanged'}];
        runtime.requests.mockResolvedValueOnce([source]).mockResolvedValueOnce(['新页面译文']);
        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(getTranslationState(owner)).toBeUndefined();

        resetFullPageTranslationRouteState();
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(2);
        expect(owner.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(owner.textContent).toContain('新页面译文');
    });

    it("route reset 后全文在途结果不得提交，同一候选可由新请求完成", async () => {
        runtime.config.display = 1;
        const source = "A full-page request from the previous route must not commit.";
        document.body.innerHTML = `<p id="route-full-page">${source}</p>`;
        const owner = document.querySelector<HTMLElement>("#route-full-page")!;
        const candidate = {element: owner, kind: "content" as const, reason: "paragraph"};
        setLayoutBox(owner, 620, 96);
        runtime.candidates = [candidate];
        runtime.pointCandidate = candidate;
        const previousRoute = deferred<string[]>();
        const currentRoute = deferred<string[]>();
        runtime.requests
            .mockImplementationOnce(() => previousRoute.promise)
            .mockImplementationOnce(() => currentRoute.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(owner, true);
        await waitForRequestCount(1);
        expect(getTranslationState(owner)?.phase).toBe("loading");

        resetFullPageTranslationRouteState();
        previousRoute.resolve([`旧译:${source}`]);
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
        await Promise.resolve();

        expect(owner.textContent).not.toContain(`旧译:${source}`);
        expect(owner.querySelector(".fluent-read-bilingual-content")).toBeNull();
        expect(owner.querySelector(".fluent-read-retry-wrapper")).toBeNull();

        handleTranslation(20, 20, {continuous: true});
        await waitForRequestCount(2);
        expect(runtime.requests).toHaveBeenCalledTimes(2);
        currentRoute.resolve([`新译:${source}`]);
        await finishScheduledWork();

        expect(getTranslationState(owner)?.phase).toBe("translated");
        expect(owner.textContent).toContain(`新译:${source}`);
        expect(owner.textContent).not.toContain(`旧译:${source}`);
    });

    it("AI 全文在途请求不因无关 class mutation 失效或二次请求", async () => {
        runtime.config.display = 1;
        runtime.config.service = "ai";
        runtime.config.model.ai = "context-model";
        runtime.config.enableAIContext = true;
        const source = "An unrelated decoration must not invalidate this active AI request.";
        document.body.innerHTML = `
            <p id="ai-owner">${source}</p>
            <aside id="unrelated">Live page decoration</aside>
        `;
        const owner = document.querySelector<HTMLElement>("#ai-owner")!;
        const unrelated = document.querySelector<HTMLElement>("#unrelated")!;
        setLayoutBox(owner, 620, 96);
        runtime.candidates = [{element: owner, kind: "content", reason: "paragraph"}];
        const provider = deferred<string[]>();
        runtime.requests.mockImplementation(() => provider.promise);

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(owner, true);
        await waitForRequestCount(1);
        expect(getTranslationState(owner)?.phase).toBe("loading");

        unrelated.classList.add("host-hover-decoration");
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "attributes",
            target: unrelated,
            attributeName: "class",
            oldValue: null,
        } as unknown as MutationRecord]);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        provider.resolve([`译:${source}`]);
        await finishScheduledWork();

        expect(runtime.requests).toHaveBeenCalledTimes(1);
        expect(getTranslationState(owner)?.phase).toBe("translated");
        expect(owner.textContent).toContain(`译:${source}`);
        expect(owner.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
    });

    it("已提交 synthetic nodes 候选处理自身 spinner/wrapper 记录后跨两帧仍保持同一 generation", async () => {
        document.body.innerHTML = `
            <div id="mixed">Readable inline prefix <strong id="emphasis">with emphasized prose.</strong>
                <p>Independent block child.</p>
            </div>
        `;
        const host = document.querySelector<HTMLElement>("#mixed")!;
        const sourceNodes = [host.firstChild as Text, document.querySelector<HTMLElement>("#emphasis")!] as const;
        setLayoutBox(host, 640, 120);
        runtime.candidates = [{element: host, nodes: sourceNodes, kind: "content", reason: "generic-inline-run"}];

        const pending = deferred<string[]>();
        runtime.requests.mockImplementationOnce(() => pending.promise);
        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(host, true);
        await vi.advanceTimersByTimeAsync(181);
        pending.resolve(runtime.requests.mock.calls[0]![0].map(origin => `译:${origin}`));
        await finishScheduledWork();

        const segment = host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        const committedState = getTranslationState(segment)!;
        const wrapper = segment.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        const settledSpinner = committedState.settledSpinner!;
        expect(committedState).toMatchObject({phase: "translated", syntheticSegment: true});
        expect(wrapper.isConnected).toBe(true);

        TestMutationObserver.instances[0]!.emit([
            {
                type: "childList", target: segment,
                addedNodes: [] as unknown as NodeList,
                removedNodes: [settledSpinner] as unknown as NodeList,
            },
            {
                type: "childList", target: segment,
                addedNodes: [wrapper] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            },
        ] as unknown as MutationRecord[]);
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(34);
        await Promise.resolve();

        expect(getTranslationState(segment)).toBe(committedState);
        expect(committedState.controller.signal.aborted).toBe(false);
        expect(segment.isConnected).toBe(true);
        expect(segment.querySelector(".fluent-read-bilingual-content")).toBe(wrapper);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it("candidate host source-only replaceChildren 在 callback 内复用 synthetic state 与译文", async () => {
        document.body.innerHTML = `
            <div id="mixed">Readable inline prefix <strong>with emphasized prose.</strong>
                <p>Independent block child.</p>
            </div>
        `;
        const host = document.querySelector<HTMLElement>("#mixed")!;
        const firstText = host.firstChild as Text;
        const firstStrong = host.querySelector<HTMLElement>("strong")!;
        setLayoutBox(host, 640, 120);
        runtime.candidates = [{
            element: host,
            nodes: [firstText, firstStrong],
            kind: "content",
            reason: "generic-inline-run",
        }];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(host, true);
        await finishScheduledWork();

        const segment = host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        const state = getTranslationState(segment)!;
        const wrapper = segment.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        const replacementText = document.createTextNode("Readable inline prefix ");
        const replacementStrong = document.createElement("strong");
        replacementStrong.textContent = "with emphasized prose.";
        const replacementBlock = document.createElement("p");
        replacementBlock.textContent = "Independent block child.";
        const removed = Array.from(host.childNodes);
        host.replaceChildren(replacementText, replacementStrong, replacementBlock);
        runtime.candidates = [{
            element: host,
            nodes: [replacementText, replacementStrong],
            kind: "content",
            reason: "generic-inline-run",
        }];
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "childList",
            target: host,
            addedNodes: [replacementText, replacementStrong, replacementBlock] as unknown as NodeList,
            removedNodes: removed as unknown as NodeList,
        } as unknown as MutationRecord]);

        expect(host.querySelector('[data-fr-translation-segment="true"]')).toBe(segment);
        expect(getTranslationState(segment)).toBe(state);
        expect(state.controller.signal.aborted).toBe(false);
        expect(state.sourceTextNodes).toEqual([
            replacementText,
            replacementStrong.firstChild,
        ]);
        expect(state.syntheticSourceNodes).toEqual([replacementText, replacementStrong]);
        expect(segment.querySelector(".fluent-read-bilingual-content")).toBe(wrapper);
        expect(segment.querySelectorAll(".fluent-read-bilingual-content")).toHaveLength(1);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(50);
        await finishScheduledWork();
        expect(getTranslationState(segment)).toBe(state);
        expect(segment.querySelector(".fluent-read-bilingual-content")).toBe(wrapper);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it("ancestor 分拆 remove/add 整组件 source-only clone 时原子迁移 synthetic 译文且不二次请求", async () => {
        const inlinePrefix = "Readable inline prefix ";
        const emphasized = "with emphasized prose.";
        document.body.innerHTML = `
            <section id="boundary">
                <article id="component">
                    <div id="mixed">${inlinePrefix}<strong>${emphasized}</strong>
                        <p>Independent block child.</p>
                    </div>
                </article>
            </section>
        `;
        const boundary = document.querySelector<HTMLElement>("#boundary")!;
        const component = document.querySelector<HTMLElement>("#component")!;
        const host = document.querySelector<HTMLElement>("#mixed")!;
        const sourceText = host.firstChild as Text;
        const sourceStrong = host.querySelector<HTMLElement>("strong")!;
        setLayoutBox(host, 640, 120);
        runtime.candidates = [{
            element: host,
            nodes: [sourceText, sourceStrong],
            kind: "content",
            reason: "generic-inline-run",
        }];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(host, true);
        await finishScheduledWork();

        const segment = host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        const state = getTranslationState(segment)!;
        const wrapper = segment.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        const replacementComponent = document.createElement("article");
        replacementComponent.id = "component";
        replacementComponent.innerHTML = `
            <div id="mixed">${inlinePrefix}<strong>${emphasized}</strong>
                <p>Independent block child.</p>
            </div>
        `;
        const replacementHost = replacementComponent.querySelector<HTMLElement>("#mixed")!;
        const replacementText = replacementHost.firstChild as Text;
        const replacementStrong = replacementHost.querySelector<HTMLElement>("strong")!;
        setLayoutBox(replacementHost, 640, 120);
        component.remove();
        boundary.appendChild(replacementComponent);
        runtime.candidates = [{
            element: replacementHost,
            nodes: [replacementText, replacementStrong],
            kind: "content",
            reason: "generic-inline-run",
        }];
        TestMutationObserver.instances.at(-1)!.emit([
            {
                type: "childList",
                target: boundary,
                addedNodes: [] as unknown as NodeList,
                removedNodes: [component] as unknown as NodeList,
            } as unknown as MutationRecord,
            {
                type: "childList",
                target: boundary,
                addedNodes: [replacementComponent] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
            } as unknown as MutationRecord,
        ]);

        expect(replacementHost.querySelector('[data-fr-translation-segment="true"]')).toBe(segment);
        expect(getTranslationState(segment)).toBe(state);
        expect(state.controller.signal.aborted).toBe(false);
        expect(segment.querySelector(".fluent-read-bilingual-content")).toBe(wrapper);
        expect(wrapper.isConnected).toBe(true);
        expect(wrapper.textContent).toContain(`译:${inlinePrefix.trim()} ${emphasized}`);
        expect(runtime.requests).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(50);
        await finishScheduledWork();
        expect(getTranslationState(segment)).toBe(state);
        expect(replacementHost.querySelector(".fluent-read-bilingual-content")).toBe(wrapper);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["href", "/after", "Readable linked source."],
        ["source", "/before", "Changed linked source."],
    ] as const)("candidate host replaceChildren 改变 %s 时不收养旧 synthetic 译文", async (_kind, href, text) => {
        document.body.innerHTML = `
            <div id="mixed"><a href="/before">Readable linked source.</a><p>Independent block.</p></div>
        `;
        const host = document.querySelector<HTMLElement>("#mixed")!;
        const firstLink = host.querySelector<HTMLAnchorElement>("a")!;
        setLayoutBox(host, 640, 120);
        runtime.candidates = [{
            element: host,
            nodes: [firstLink],
            kind: "content",
            reason: "generic-inline-run",
        }];

        autoTranslateEnglishPage();
        await vi.advanceTimersByTimeAsync(50);
        TestIntersectionObserver.instances[0]!.emit(host, true);
        await finishScheduledWork();

        const segment = host.querySelector<HTMLElement>('[data-fr-translation-segment="true"]')!;
        const state = getTranslationState(segment)!;
        const wrapper = segment.querySelector<HTMLElement>(".fluent-read-bilingual-content")!;
        const replacementLink = document.createElement("a");
        replacementLink.setAttribute("href", href);
        replacementLink.textContent = text;
        const replacementBlock = document.createElement("p");
        replacementBlock.textContent = "Independent block.";
        const removed = Array.from(host.childNodes);
        host.replaceChildren(replacementLink, replacementBlock);
        runtime.candidates = [{
            element: host,
            nodes: [replacementLink],
            kind: "content",
            reason: "generic-inline-run",
        }];
        TestMutationObserver.instances.at(-1)!.emit([{
            type: "childList",
            target: host,
            addedNodes: [replacementLink, replacementBlock] as unknown as NodeList,
            removedNodes: removed as unknown as NodeList,
        } as unknown as MutationRecord]);

        expect(getTranslationState(segment)).toBeUndefined();
        expect(state.controller.signal.aborted).toBe(true);
        expect(segment.isConnected).toBe(false);
        expect(wrapper.isConnected).toBe(false);
        expect(host.querySelector('[data-fr-translation-segment="true"]')).toBeNull();
        expect(host.querySelector(".fluent-read-bilingual-content")).toBeNull();
        expect(replacementLink.getAttribute("href")).toBe(href);
        expect(replacementLink.textContent).toBe(text);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it('控件同一 Text 节点的分槽语义改变时，迟到结果不能按相同拼接原文写回', async () => {
        document.body.innerHTML = '<button id="control"><span>Hello world</span><span> again</span></button>';
        const owner = document.querySelector<HTMLElement>('#control')!;
        const first = owner.children[0]!.firstChild as Text;
        const second = owner.children[1]!.firstChild as Text;
        runtime.candidates = [{element: owner, kind: 'control', reason: 'split-label'}];
        const request = deferred<string[]>();
        runtime.requests.mockReturnValueOnce(request.promise);
        translateBilingualFixture(owner, false);
        await waitForRequestCount(1);
        const state = getTranslationState(owner)!;
        expect(state.sourceText).toBe('Hello world again');

        first.data = 'Hello';
        second.data = ' world again';
        expect(owner.textContent).toBe('Hello world again');
        request.resolve(['你好世界', '再次']);
        await finishScheduledWork();

        expect(getTranslationState(owner)).toBeUndefined();
        expect(state.controller.signal.aborted).toBe(true);
        expect(first.data).toBe('Hello');
        expect(second.data).toBe(' world again');
        expect(owner.querySelectorAll('[data-fr-translation-owned="true"]')).toHaveLength(0);
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])(
        '控件请求在途时同源 Text 重挂后，恢复使用实际提交节点且保留宿主后续写入=%s',
        async (hostEditsAfterCommit) => {
            document.body.innerHTML = '<button id="control"><span id="label">Save changes</span></button>';
            const owner = document.querySelector<HTMLElement>('#control')!;
            const label = document.querySelector<HTMLElement>('#label')!;
            const original = label.firstChild as Text;
            runtime.candidates = [{element: owner, kind: 'control', reason: 'control-label'}];
            const request = deferred<string[]>();
            runtime.requests.mockReturnValueOnce(request.promise);

            translateBilingualFixture(owner, false);
            await waitForRequestCount(1);
            const state = getTranslationState(owner)!;
            const replacement = document.createTextNode('Save changes');
            label.replaceChildren(replacement);
            request.resolve(['保存更改']);
            await finishScheduledWork();

            expect(getTranslationState(owner)).toBe(state);
            expect(replacement.data).toBe('保存更改');
            expect(state.translatedTextValues?.get(replacement)).toBe('保存更改');
            expect(state.originalTextValues).toEqual([{node: replacement, value: 'Save changes'}]);
            if (hostEditsAfterCommit) replacement.data = 'Changes saved by host';
            restoreOriginalContent();
            expect(label.firstChild).toBe(replacement);
            expect(replacement.data).toBe(hostEditsAfterCommit ? 'Changes saved by host' : 'Save changes');
            expect(original.isConnected).toBe(false);
            expect(owner.querySelectorAll('[data-fr-translation-owned="true"]')).toHaveLength(0);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        },
    );

    it.each(['content', 'control'] as const)(
        '宿主悬停反复写入同值 title/lang 时 %s 译文不会被恢复或重挂',
        async (kind) => {
            runtime.config.display = 0;
            document.body.innerHTML = '<p id="stable" title="Reading help" lang="en">Stable translated source.</p>';
            const owner = document.querySelector<HTMLElement>('#stable')!;
            setLayoutBox(owner, 600, 90);
            runtime.candidates = [{element: owner, kind, reason: 'stable-attribute-owner'}];
            autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(50);
            TestIntersectionObserver.instances[0]!.emit(owner, true);
            await finishScheduledWork();

            const state = getTranslationState(owner)!;
            const originalTranslatedHTML = owner.innerHTML;
            const slot = owner.querySelector('.fluent-read-single-slot');
            expect(state.phase).toBe('translated');
            for (let frame = 0; frame < 8; frame += 1) {
                const records = ['title', 'lang'].map((attributeName) => {
                    const oldValue = owner.getAttribute(attributeName);
                    owner.setAttribute(attributeName, oldValue!);
                    return {type: 'attributes', target: owner, attributeName, oldValue,
                        addedNodes: [], removedNodes: []} as unknown as MutationRecord;
                });
                TestMutationObserver.instances[0]!.emit(records);
                // 在 observer 回调后立即断言，不能让缓存命中后的下一帧重挂掩盖闪回。
                expect(getTranslationState(owner)).toBe(state);
                expect(owner.innerHTML).toBe(originalTranslatedHTML);
                await vi.advanceTimersByTimeAsync(16);
            }
            await finishScheduledWork();
            expect(state.controller.signal.aborted).toBe(false);
            expect(owner.querySelector('.fluent-read-single-slot')).toBe(slot);
            expect(runtime.requests).toHaveBeenCalledTimes(1);
        },
    );

    it.each(['direct', 'nested'] as const)(
        '仅译文 %s 来源在同一 owner 内克隆重建时保留当前原文和宿主随后编辑',
        async (layout) => {
            runtime.config.display = 0;
            runtime.config.fullPageTranslationMode = 'all';
            let source = 'Preserve this source across an equivalent innerHTML rewrite.';
            document.body.innerHTML = layout === 'direct'
                ? `<p id="owner">${source}</p>`
                : `<p id="owner"><strong><em>${source}</em></strong></p>`;
            const owner = document.querySelector<HTMLElement>('#owner')!;
            setLayoutBox(owner, 600, 90);
            runtime.candidates = [{element: owner, kind: 'content', reason: 'same-owner-single-rewrite'}];
            autoTranslateEnglishPage();
            await finishScheduledWork();

            for (let rewrite = 0; rewrite < 2; rewrite += 1) {
                const removed = Array.from(owner.childNodes);
                owner.innerHTML = owner.innerHTML;
                const added = Array.from(owner.childNodes);
                const clonedSlot = owner.querySelector('.fluent-read-single-slot')!;
                const clonedSource = clonedSlot.firstChild as Text;
                expect(clonedSlot.shadowRoot).toBeNull();
                if (rewrite === 1) {
                    source = 'The host has replaced this source with a fresh value.';
                    clonedSource.data = source;
                }
                TestMutationObserver.instances[0]!.emit([{
                    type: 'childList', target: owner, addedNodes: added, removedNodes: removed,
                } as unknown as MutationRecord]);
                // 直接在回调后断言，不能用下一轮 discovery/cache 重渲染掩盖原文丢失。
                expect(owner.textContent).toBe(source);
                expect(owner.contains(clonedSource)).toBe(true);
                await finishScheduledWork();
                expect(owner.textContent).toBe(source);
                expect(singleTranslationText(owner)).toBe(`译:${source}`);
                expect(owner.querySelectorAll('.fluent-read-single-slot')).toHaveLength(1);
            }
            restoreOriginalContent();
            expect(owner.textContent).toBe(source);
            expect(owner.querySelector('.fluent-read-single-slot')).toBeNull();
            expect(runtime.requests).toHaveBeenCalledTimes(2);
        },
    );

    it('同一 owner 单译文槽克隆后立即恢复，先解包新槽而不等待 mutation discovery', async () => {
        runtime.config.display = 0;
        runtime.config.fullPageTranslationMode = 'all';
        const source = 'Restore this original before any mutation callback.';
        document.body.innerHTML = `<p id="owner">${source}</p>`;
        const owner = document.querySelector<HTMLElement>('#owner')!;
        setLayoutBox(owner, 600, 90);
        runtime.candidates = [{element: owner, kind: 'content', reason: 'restore-cloned-single'}];
        autoTranslateEnglishPage();
        await finishScheduledWork();
        owner.innerHTML = owner.innerHTML;
        const clonedSource = owner.querySelector('.fluent-read-single-slot')!.firstChild!;

        restoreOriginalContent();
        expect(owner.firstChild).toBe(clonedSource);
        expect(owner.textContent).toBe(source);
        expect(owner.querySelector('[data-fr-translation-owned="true"]')).toBeNull();
        expect(runtime.requests).toHaveBeenCalledTimes(1);
    });

    it.each(['class', 'hidden'] as const)(
        '仅译文已提交后，后代原文通过 %s 进入保护区会撤下对应译文槽',
        async (attributeName) => {
            runtime.config.display = 0;
            runtime.config.fullPageTranslationMode = 'all';
            document.body.innerHTML = '<p id="owner">Readable source <span id="protected">formerly readable suffix.</span></p>';
            const owner = document.querySelector<HTMLElement>('#owner')!;
            const descendant = document.querySelector<HTMLElement>('#protected')!;
            setLayoutBox(owner, 600, 90);
            runtime.candidates = [{element: owner, kind: 'content', reason: 'single-descendant-protection'}];
            autoTranslateEnglishPage();
            await finishScheduledWork();
            const state = getTranslationState(owner)!;
            const protectedSlot = descendant.querySelector('.fluent-read-single-slot')!;
            expect(state.phase).toBe('translated');
            expect(protectedSlot).not.toBeNull();

            descendant.setAttribute(attributeName, attributeName === 'class' ? 'notranslate' : '');
            TestMutationObserver.instances[0]!.emit([{
                type: 'attributes', target: descendant, attributeName, oldValue: null,
                addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord]);
            await finishScheduledWork();

            expect(state.controller.signal.aborted).toBe(true);
            expect(protectedSlot.isConnected).toBe(false);
            expect(descendant.querySelector('.fluent-read-single-slot')).toBeNull();
            expect(descendant.textContent).toBe('formerly readable suffix.');
            expect(singleTranslationText(owner)).toBe('译:Readable source ');
            expect(runtime.requests).toHaveBeenCalledTimes(2);
            expect(runtime.requests).toHaveBeenNthCalledWith(1, ['Readable source formerly readable suffix.']);
            expect(runtime.requests).toHaveBeenNthCalledWith(2, ['Readable source ']);
        },
    );

    it.each(['loading', 'translated', 'error'] as const)(
        '%s owner 样式未变时，后代 notranslate class 变化仍会更新翻译来源',
        async (phase) => {
            runtime.config.display = 1;
            document.body.innerHTML = '<p id="owner">Readable source <span id="protected">formerly readable suffix.</span></p>';
            const owner = document.querySelector<HTMLElement>('#owner')!;
            const descendant = document.querySelector<HTMLElement>('#protected')!;
            setLayoutBox(owner, 600, 90);
            runtime.candidates = [{element: owner, kind: 'content', reason: 'descendant-class-owner'}];
            const request = deferred<string[]>();
            if (phase === 'loading') runtime.requests.mockReturnValueOnce(request.promise);
            if (phase === 'error') runtime.requests.mockRejectedValueOnce(new Error('Temporarily unavailable'));
            autoTranslateEnglishPage();
            await vi.advanceTimersByTimeAsync(50);
            TestIntersectionObserver.instances[0]!.emit(owner, true);
            if (phase === 'loading') await waitForRequestCount(1);
            else await finishScheduledWork();
            const state = getTranslationState(owner)!;
            expect(state.phase).toBe(phase);

            descendant.className = 'notranslate';
            TestMutationObserver.instances[0]!.emit([{
                type: 'attributes', target: descendant, attributeName: 'class', oldValue: null,
                addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord]);
            await vi.advanceTimersByTimeAsync(501);

            expect(state.controller.signal.aborted).toBe(true);
            expect(getTranslationState(owner)).not.toBe(state);
            if (phase === 'loading') {
                request.resolve(['译:Readable source ', '译:formerly readable suffix.']);
            }
            await finishScheduledWork();
            TestIntersectionObserver.instances[0]!.emit(owner, true);
            await finishScheduledWork();
            expect(descendant.textContent).toBe('formerly readable suffix.');
            // 安静窗口结束后模拟浏览器对重新观察的锚点派发 IO。
            TestIntersectionObserver.instances[0]!.emit(owner, true);
            await finishScheduledWork();
            expect(owner.querySelector('.fluent-read-bilingual-content')?.textContent)
                .toBe('译:Readable source ');
        },
    );

    it('失败段落支持用备用服务局部重试：跳过冷却、保留已成功段落且不修改默认服务配置', async () => {
        runtime.config.service = 'microsoft';
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<p id="ok">First healthy paragraph.</p><p id="bad">Second rate-limited paragraph.</p>';
        const ok = document.querySelector<HTMLElement>('#ok')!;
        const bad = document.querySelector<HTMLElement>('#bad')!;
        setLayoutBox(ok, 600, 40);
        setLayoutBox(bad, 600, 40);
        runtime.candidates = [
            {element: ok, kind: 'content', reason: 'fallback-ok'},
            {element: bad, kind: 'content', reason: 'fallback-bad'},
        ];
        const rateLimitError = Object.assign(new Error('429 Too Many Requests'), {
            kind: 'rate-limit',
            statusCode: 429,
            retryAfterMs: 30_000,
        });
        runtime.requests.mockImplementation(async (origins) => {
            if (origins.some(text => text.includes('Second rate-limited'))) {
                const lastOption = runtime.requestOptions[runtime.requestOptions.length - 1];
                if (lastOption?.serviceOverride === 'microsoft') throw rateLimitError;
            }
            return origins.map(origin => `译:${origin}`);
        });

        autoTranslateEnglishPage();
        await finishScheduledWork();

        const beforeFallback = getFullPageTranslationProgress();
        expect(beforeFallback).toMatchObject({
            completed: 1,
            failed: 1,
            retryable: 1,
            failureReason: 'rate-limit',
            fallbackService: {id: 'freeTranslation'},
        });
        // 普通重试受 30s 冷却限制被拦截
        expect(runFullPageFailureAction(beforeFallback.sessionId, 'retry')).toBe(0);
        // 备用服务重试绕过旧服务冷却，仅重试失败段落，且不改动默认配置
        expect(runFullPageFailureAction(beforeFallback.sessionId, 'retry-fallback')).toBe(1);
        await finishScheduledWork();

        const afterFallback = getFullPageTranslationProgress();
        expect(afterFallback.completed).toBe(2);
        expect(afterFallback.failed).toBe(0);
        expect(afterFallback.failureReason).toBeUndefined();
        expect(afterFallback.fallbackService).toBeUndefined();
        expect(runtime.config.service).toBe('microsoft');
        expect(runtime.requests).toHaveBeenCalledTimes(3);
        expect(runtime.requestOptions[2]?.serviceOverride).toBe('freeTranslation');
        expect(ok.querySelector('.fluent-read-bilingual-content')?.textContent).toBe('译:First healthy paragraph.');
        expect(bad.querySelector('.fluent-read-bilingual-content')?.textContent).toBe('译:Second rate-limited paragraph.');
    });

    it('removeScheduledForStateTarget 仅删除目标合成段，保留同宿主兄弟合成段并在断连时回退 syntheticHost', () => {
        document.body.innerHTML = '<div id="host"><span id="seg-a" data-fr-translation-segment="true">Alpha text</span><span id="seg-b" data-fr-translation-segment="true">Beta text</span></div>';
        const host = document.querySelector<HTMLElement>('#host')!;
        const segA = document.querySelector<HTMLElement>('#seg-a')!;
        const segB = document.querySelector<HTMLElement>('#seg-b')!;
        const textA = segA.firstChild as Text;
        const textB = segB.firstChild as Text;

        const attemptA = beginTranslation(segA, 'bilingual', 'content', true, 'Alpha text', [textA])!;
        attemptA.state.syntheticHost = host;
        attemptA.state.syntheticSourceNodes = [textA];
        const candA = {element: host, nodes: [textA], kind: 'content' as const, reason: 'seg-a'};
        const candB = {element: host, nodes: [textB], kind: 'content' as const, reason: 'seg-b'};
        const onProgress = vi.fn();
        const session = {
            scheduled: new Map<Node, unknown>([[textA, candA], [textB, candB]]),
            pending: new Map<Node, unknown>([[textA, candA], [textB, candB]]),
            pendingMetadata: new Map<Node, unknown>([[textA, {source: 'Alpha text', queuedAt: 1, sequence: 1}], [textB, {source: 'Beta text', queuedAt: 1, sequence: 2}]]),
            candidateAnchors: new Map(),
            observedCandidates: new Map(),
            candidateOwnerKeys: new Map([[host, new Set<Node>([textA, textB])]]),
            observer: {unobserve: vi.fn()},
        } as unknown as FullPageSession;

        // 1. segA 仍连接在 host 内时，仅移除 candA，绝不误删兄弟 candB。
        removeScheduledForStateTarget(session, segA, onProgress);
        expect(session.scheduled.has(textA)).toBe(false);
        expect(session.scheduled.has(textB)).toBe(true);
        expect(session.pending.has(textB)).toBe(true);

        // 2. segA 已断连（parentElement === null）时，回退 state.syntheticHost 仍能精确定位并移除 candA，同时保留 candB。
        const candA2 = {element: host, nodes: [textA], kind: 'content' as const, reason: 'seg-a-detached'};
        session.scheduled.set(textA, candA2);
        session.pending.set(textA, candA2);
        session.candidateOwnerKeys.get(host)!.add(textA);
        segA.remove();
        expect(segA.parentElement).toBeNull();
        removeScheduledForStateTarget(session, segA, onProgress);
        expect(session.scheduled.has(textA)).toBe(false);
        expect(session.scheduled.has(textB)).toBe(true);
        expect(onProgress).toHaveBeenCalledTimes(2);

        // 3. 断连且无 syntheticHost/来源节点数组的合成段也能安全清理而不抛出。
        const orphanSeg = document.createElement('span');
        orphanSeg.textContent = 'Orphan segment';
        const orphanAttempt = beginTranslation(orphanSeg, 'bilingual', 'content', true, 'Orphan segment')!;
        orphanAttempt.state.syntheticHost = undefined;
        orphanAttempt.state.syntheticSourceNodes = undefined;
        orphanAttempt.state.sourceTextNodes = undefined;
        removeScheduledForStateTarget(session, orphanSeg, onProgress);
        expect(session.scheduled.has(textB)).toBe(true);
    });

    it('滚动期间 restartStatefulTarget 先 defer 再注销，节点不脱离会话且滚动停止后恢复重译', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<p id="scroll-p">Initial paragraph text.</p>';
        const target = document.querySelector<HTMLElement>('#scroll-p')!;
        setLayoutBox(target, 600, 40);
        runtime.candidates = [{element: target, kind: 'content', reason: 'scroll-defer'}];

        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(getFullPageTranslationProgress().completed).toBe(1);

        // 进入滚动窗口并触发来源文本变更（进入 restartStatefulTarget -> scrollController.defer）。
        document.dispatchEvent(new window.Event('scroll'));
        target.firstChild!.nodeValue = 'Updated paragraph text while scrolling.';
        TestMutationObserver.instances.forEach((observer) => {
            observer.emit([{
                type: 'characterData',
                target: target.firstChild!,
                addedNodes: [] as unknown as NodeList,
                removedNodes: [] as unknown as NodeList,
                attributeName: null,
                oldValue: 'Initial paragraph text.',
            } as unknown as MutationRecord]);
        });
        await Promise.resolve();
        await Promise.resolve();

        // 滚动期被 defer 时，target 必须仍保留在会话 outcomes 中（completed === 1，未过早注销）。
        expect(getFullPageTranslationProgress().completed).toBe(1);

        // 滚动结束后 onIdle 触发重启并重新翻译新文本。
        vi.advanceTimersByTime(500);
        await finishScheduledWork();
        expect(target.querySelector('.fluent-read-bilingual-content')?.textContent).toBe('译:Updated paragraph text while scrolling.');
    });

    it('SPA 路由切换立即清理断连旧页 outcomes 与未派发队列，且旧页异步结算不触发新页回退重试', async () => {
        runtime.config.display = 1;
        runtime.config.fullPageTranslationMode = 'all';
        document.body.innerHTML = '<main><p id="old-done">Old page translated.</p><p id="old-inflight">Old page inflight.</p></main>';
        const oldDone = document.querySelector<HTMLElement>('#old-done')!;
        const oldInflight = document.querySelector<HTMLElement>('#old-inflight')!;
        setLayoutBox(oldDone, 600, 40);
        setLayoutBox(oldInflight, 600, 40);
        runtime.candidates = [
            {element: oldDone, kind: 'content', reason: 'old-done'},
            {element: oldInflight, kind: 'content', reason: 'old-inflight'},
        ];
        let resolveOldInflight!: (value: string[]) => void;
        runtime.requests.mockImplementation((origins) => {
            if (origins.some(text => text.includes('Old page inflight'))) {
                return new Promise<string[]>(resolve => { resolveOldInflight = resolve; });
            }
            return Promise.resolve(origins.map(text => `译:${text}`));
        });

        autoTranslateEnglishPage();
        await finishScheduledWork();
        expect(getFullPageTranslationProgress().completed).toBe(1);

        // 模拟 SPA 卸载旧页 DOM 并切换路由，新页为空。
        oldDone.remove();
        runtime.candidates = [];
        resetFullPageTranslationRouteState();
        await Promise.resolve();
        await Promise.resolve();
        // 断连的旧页 outcomes 必须立即从进度计数清理（不再残留 completed: 1）。
        expect(getFullPageTranslationProgress().completed).toBe(0);

        // 旧页在途请求在切路由后异步结算时，finalizeFullPageCandidate 复核 renderCommitGeneration 并直接忽略。
        const requestsBeforeSettle = runtime.requests.mock.calls.length;
        resolveOldInflight(['译:Old page inflight.']);
        await finishScheduledWork();
        expect(runtime.requests).toHaveBeenCalledTimes(requestsBeforeSettle);
    });

});
