/**
 * @file src/features/full-page-translation/public.ts
 * 文件职责：汇总全文翻译 feature 给其他模块使用的稳定能力，并在冷启动阶段以零静态运行时依赖惰性按需加载全文引擎、双语切换、局部翻译、个人校订与浏览器内置翻译模块。
 * 主要内容：静态仅暴露轻量的内存进度源、工具栏状态通知与 Google 网页代理入口；未触发翻译前，状态查询与清理/取消调用同步 O(1) 返回空态或安全空操作，首次真正启动全文、悬停、局部翻译或个人校订时再动态导入并复用对应实现，使用代次守卫防止迟到启动。
 * 模块边界：公共出口不静态引入 content/runtime、renderer、state、Vue 面板或翻译引擎核心；进度面板生命周期由 ui/public 单独提供，内部子模块仍通过各自相对路径组装。
 */
import {resolveSiteTranslationDisplay, type SiteTranslationDisplayConfig} from '@/src/core/site-rules/domain';
import type {FullPageTranslationConfigSnapshot} from './content/translationRequest';
import type {FrameTranslationState} from './content/frameSession';
import type {PageTranslationInvocation} from './content/runtime';
import type {TranslationSectionAction, TranslationSectionResult, TranslationSectionSummary} from './content/sectionTranslation';
import type {PersonalCorrectionPair} from './content/personalCorrections';
import type {BrowserBuiltinPrepareResult} from './content/browserBuiltinTranslate';
import type {TranslationToolbarStatus} from './toolbarStatus';

export {subscribeFullPageTranslationProgress} from './progress';
export {
    getTranslationToolbarStatus,
    subscribeTranslationToolbarStatus,
    getFullPageTranslationDiagnostic,
    getFullPageTranslationDocumentToken,
} from './content/stateNotification';
export {openWholePageGoogleWebTranslate} from './content/wholePageTranslateState';
export {getPageSourceTitle} from './content/pageTitleSource';

export type {
    PageTranslationInvocation,
    TranslationSectionAction,
    TranslationSectionResult,
    TranslationSectionSummary,
    TranslationToolbarStatus,
    PersonalCorrectionPair,
    BrowserBuiltinPrepareResult,
};

type RuntimeModule = typeof import('./content/runtime');
type DisplayModeModule = typeof import('./content/displayMode');
type StateModule = typeof import('./content/state');
type SectionModule = typeof import('./content/sectionTranslation');
type PersonalCorrectionsModule = typeof import('./content/personalCorrections');
type BrowserBuiltinModule = typeof import('./content/browserBuiltinTranslate');

interface LoadedFullPageCore {
    readonly runtime: RuntimeModule;
    readonly displayMode: DisplayModeModule;
    readonly state: StateModule;
}

let loadedCore: LoadedFullPageCore | null = null;
let loadingCore: Promise<LoadedFullPageCore> | null = null;
let fullPageGeneration = 0;
let hoverGeneration = 0;

let loadedSection: SectionModule | null = null;
let loadingSection: Promise<SectionModule> | null = null;

let loadedPersonalCorrections: PersonalCorrectionsModule | null = null;
let loadingPersonalCorrections: Promise<PersonalCorrectionsModule> | null = null;

let loadedBrowserBuiltin: BrowserBuiltinModule | null = null;
let loadingBrowserBuiltin: Promise<BrowserBuiltinModule> | null = null;

function loadFullPageCore(): Promise<LoadedFullPageCore> {
    if (!loadingCore) {
        loadingCore = Promise.all([
            import('./content/runtime'),
            import('./content/displayMode'),
            import('./content/state'),
        ]).then(([runtime, displayMode, state]) => {
            loadedCore = {runtime, displayMode, state};
            return loadedCore;
        }).finally(() => {
            loadingCore = null;
        });
    }
    return loadingCore;
}

function loadSectionModule(): Promise<SectionModule> {
    if (loadedSection) return Promise.resolve(loadedSection);
    if (!loadingSection) {
        loadingSection = import('./content/sectionTranslation').then((mod) => {
            loadedSection = mod;
            return mod;
        }).finally(() => {
            loadingSection = null;
        });
    }
    return loadingSection;
}

function loadPersonalCorrectionsModule(): Promise<PersonalCorrectionsModule> {
    if (loadedPersonalCorrections) return Promise.resolve(loadedPersonalCorrections);
    if (!loadingPersonalCorrections) {
        loadingPersonalCorrections = import('./content/personalCorrections').then((mod) => {
            loadedPersonalCorrections = mod;
            return mod;
        }).finally(() => {
            loadingPersonalCorrections = null;
        });
    }
    return loadingPersonalCorrections;
}

function loadBrowserBuiltinModule(): Promise<BrowserBuiltinModule> {
    if (loadedBrowserBuiltin) return Promise.resolve(loadedBrowserBuiltin);
    if (!loadingBrowserBuiltin) {
        loadingBrowserBuiltin = import('./content/browserBuiltinTranslate').then((mod) => {
            loadedBrowserBuiltin = mod;
            return mod;
        }).finally(() => {
            loadingBrowserBuiltin = null;
        });
    }
    return loadingBrowserBuiltin;
}

export function autoTranslateEnglishPage(
    invocation?: PageTranslationInvocation,
    configOverride?: FullPageTranslationConfigSnapshot,
): number | undefined | Promise<number | undefined> {
    if (loadedCore) return loadedCore.runtime.autoTranslateEnglishPage(invocation, configOverride);
    const generation = ++fullPageGeneration;
    return loadFullPageCore().then(({runtime}) => (
        generation === fullPageGeneration ? runtime.autoTranslateEnglishPage(invocation, configOverride) : undefined
    ));
}

export function cancelPendingHoverTranslation(): void {
    hoverGeneration += 1;
    loadedCore?.runtime.cancelPendingHoverTranslation();
}

export function handleTranslation(
    ...args: Parameters<RuntimeModule['handleTranslation']>
): void {
    if (loadedCore) {
        loadedCore.runtime.handleTranslation(...args);
        return;
    }
    const pageGeneration = fullPageGeneration;
    const pendingHoverGeneration = ++hoverGeneration;
    void loadFullPageCore().then(({runtime}) => {
        if (pageGeneration === fullPageGeneration && pendingHoverGeneration === hoverGeneration) {
            runtime.handleTranslation(...args);
        }
    });
}

export function invalidateFullPageTranslationSessionCache(): void {
    loadedCore?.runtime.invalidateFullPageTranslationSessionCache();
}

export function isFullPageTranslationActive(): boolean {
    return loadedCore ? loadedCore.runtime.isFullPageTranslationActive() : false;
}

export function getFullPageTranslationFrameState(): Omit<FrameTranslationState, 'enabled'> {
    if (loadedCore) return loadedCore.runtime.getFullPageTranslationFrameState();
    return {revision: 0, sessionId: null};
}

export function getFullPageTranslationSessionId(): number | undefined {
    return loadedCore?.runtime.getFullPageTranslationSessionId();
}

export function readFullPageUnchangedCompletion(
    owner: HTMLElement,
    sessionId: number,
    source: string,
) {
    if (loadedCore) return loadedCore.runtime.readFullPageUnchangedCompletion(owner, sessionId, source);
    return {status: 'unavailable' as const, reason: 'owner-unavailable' as const};
}

export function resetFullPageTranslationRouteState(): void {
    fullPageGeneration += 1;
    loadedCore?.runtime.resetFullPageTranslationRouteState();
}

export function restoreOriginalContent(): void {
    fullPageGeneration += 1;
    loadedCore?.runtime.restoreOriginalContent();
}

export function switchActiveFullPageDisplayMode(mode: 'single' | 'bilingual'): boolean {
    return loadedCore ? loadedCore.runtime.switchActiveFullPageDisplayMode(mode) : false;
}

export function noteBilingualHostGesture(): void {
    loadedCore?.state.beginBilingualArtifactHostWriteGesture();
}

/** 配置订阅只在显示、顺序或原文字体对齐变化且全文引擎已加载时遍历工件；空闲页零运行时加载。 */
export function createPageTranslationDisplayModeSync<
    T extends SiteTranslationDisplayConfig & {translationBeforeOriginal?: boolean; matchSourceFont?: boolean},
>(
    initial: T,
    applyPreferences: (next: T) => void,
): (next: T) => void {
    const readDisplay = (settings: T) => resolveSiteTranslationDisplay(
        settings,
        typeof location === 'undefined' ? '' : location.href,
    );
    let previous = readDisplay(initial);
    let previousOrder = Boolean(initial.translationBeforeOriginal);
    let previousMatchSourceFont = initial.matchSourceFont !== false;
    return (next: T) => {
        applyPreferences(next);
        const nextOrder = Boolean(next.translationBeforeOriginal);
        const nextDisplay = readDisplay(next);
        const nextMatchSourceFont = next.matchSourceFont !== false;
        const fontAlignmentChanged = nextMatchSourceFont !== previousMatchSourceFont;
        if (nextDisplay === previous && nextOrder === previousOrder && !fontAlignmentChanged) return;
        previous = nextDisplay;
        previousOrder = nextOrder;
        previousMatchSourceFont = nextMatchSourceFont;
        if (!loadedCore) return;
        if (fontAlignmentChanged) loadedCore.state.releaseDocumentBilingualRenderingContainment(document);
        loadedCore.displayMode.syncPageTranslationDisplayMode(nextDisplay, next.translationBeforeOriginal, fontAlignmentChanged);
    };
}

export function inspectTranslationSection(
    ...args: Parameters<SectionModule['inspectTranslationSection']>
): TranslationSectionSummary {
    if (loadedSection) return loadedSection.inspectTranslationSection(...args);
    void loadSectionModule();
    return {total: 0, active: 0, pending: 0, truncated: false, action: 'empty'};
}

export function toggleTranslationSection(
    ...args: Parameters<SectionModule['toggleTranslationSection']>
): Promise<TranslationSectionResult> {
    return loadSectionModule().then((mod) => mod.toggleTranslationSection(...args));
}

export function ensureTranslationSection(
    ...args: Parameters<SectionModule['ensureTranslationSection']>
): Promise<TranslationSectionResult> {
    return loadSectionModule().then((mod) => mod.ensureTranslationSection(...args));
}

export function readPersonalCorrectionPair(
    ...args: Parameters<PersonalCorrectionsModule['readPersonalCorrectionPair']>
): PersonalCorrectionPair | null {
    return loadedPersonalCorrections ? loadedPersonalCorrections.readPersonalCorrectionPair(...args) : null;
}

export function listVisiblePersonalCorrectionPairs(
    ...args: Parameters<PersonalCorrectionsModule['listVisiblePersonalCorrectionPairs']>
): PersonalCorrectionPair[] {
    return loadedPersonalCorrections ? loadedPersonalCorrections.listVisiblePersonalCorrectionPairs(...args) : [];
}

export function refreshVisiblePersonalCorrections(): Promise<void> {
    return loadPersonalCorrectionsModule().then((mod) => mod.refreshVisiblePersonalCorrections());
}

export function watchPersonalCorrectionContext(signal: AbortSignal): void {
    if (loadedPersonalCorrections) {
        loadedPersonalCorrections.watchPersonalCorrectionContext(signal);
        return;
    }
    void loadPersonalCorrectionsModule().then((mod) => {
        if (!signal.aborted) mod.watchPersonalCorrectionContext(signal);
    });
}

export function disableVisiblePersonalCorrections(): void {
    loadedPersonalCorrections?.disableVisiblePersonalCorrections();
}

export function prepareBrowserBuiltinTranslation(
    ...args: Parameters<BrowserBuiltinModule['prepareBrowserBuiltinTranslation']>
): Promise<BrowserBuiltinPrepareResult> {
    return loadBrowserBuiltinModule().then((mod) => mod.prepareBrowserBuiltinTranslation(...args));
}
