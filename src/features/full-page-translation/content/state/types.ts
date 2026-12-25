/**
 * @file src/features/full-page-translation/content/state/types.ts
 * 文件职责：集中定义全文与悬浮翻译节点状态机的共享类型、选择器常量、结构签名预算及基础样式读取辅助函数。
 * 主要内容：导出 TranslationState、BilingualTranslationReplay、TranslationLayoutStyleOverride、TranslationLayoutRootObserver、CompactOriginalTooltipLifecycle 等核心接口，以及双语工件选择器、单文本槽选择器、结构属性清单与有界哈希预算常量。
 * 模块边界：本文件仅包含纯类型声明、冻结常量与零副作用的样式读取工具，不持有 WeakMap 或 DOM 观察器实例，也不依赖 state/ 下其他模块或 runtime。
 */
import type {TranslationScope} from '@/src/core/translation/public';

export type TranslationDisplayMode = "bilingual" | "single";
export type TranslationPhase = "loading" | "translated" | "error";
export type TranslationTargetKind = "content" | "control";

export interface TranslationLayoutStyleOverride {
    property: string;
    value: string;
    priority: string;
}

export interface BilingualTranslationReplay {
    /** 本次服务与显式模式覆盖用于限制已有译文的即时显示切换。 */
    service?: string;
    displayModeOverridden?: true;
    /** 扩展保存当前翻译的源语言，稍后主动开启校订仍能沿用原请求语言。 */
    sourceLanguage?: string;
    /** 个人校订来源随骨架重挂保留，不混入译文文字。 */
    personalCorrectionId?: string;
    sources: readonly string[];
    translations: readonly string[];
    /** 整句行内代码协议的本地来源，仅供重放复验，不发送给服务。 */
    inlineCodeTexts?: readonly string[];
    /** 单个代码节点的受限属性标记，须随文字一起冻结和复验。 */
    inlineCodeClasses?: readonly (string | null)[];
    /** 与代码位置相邻的原生 Text（含空白），仅保存在本地。 */
    inlineCodeSourceTexts?: readonly string[];
    targetLanguage: string;
    style: number;
    /** 首次提交已冻结的换行选项，骨架重放不得跟随后改的全局设置。 */
    longParagraphLineBreak?: boolean;
    translationBeforeOriginal?: boolean;
}

export interface TranslationLayoutPropertySnapshot {
    property: string;
    overrideValue: string;
    overridePriority: string;
    originalValue: string;
    originalPriority: string;
    appliedValue: string;
    appliedPriority: string;
}

export interface SharedTranslationLayoutOverride {
    originalStyleAttribute: string | null;
    renderedStyleAttribute: string | null;
    properties: TranslationLayoutPropertySnapshot[];
    owners: Set<WeakRef<HTMLElement>>;
    canRestoreExactStyleAttribute: boolean;
}

export type TranslationLayoutObserverRoot = Document | ShadowRoot;

export interface TranslationLayoutRootObserver {
    observer: MutationObserver;
    owners: Set<WeakRef<HTMLElement>>;
    releaseResizeListener: () => void;
    cancelPendingResize: () => void;
    rootRef: WeakRef<TranslationLayoutObserverRoot>;
    targetRef: WeakRef<Node>;
    options: MutationObserverInit;
    paused: boolean;
    ref: WeakRef<TranslationLayoutRootObserver>;
}

export interface TranslationState {
    mode: TranslationDisplayMode;
    /** 内容块使用上下双语；按钮等交互控件只替换内部可见文字。 */
    kind: TranslationTargetKind;
    phase: TranslationPhase;
    generation: number;
    /** 仅布局观察器清理已脱离的 loading owner 时记录，不能视为用户恢复。 */
    layoutDetachedDiscard?: true;
    sourceText: string;
    /** 创建请求时可见的文本槽节点身份，早于任何实时替换。 */
    sourceTextNodes?: readonly Text[];
    sourceHTML: string;
    /** 忽略普通展示属性，但保留输出骨架、保护槽位置与安全链接语义的有界结构快照。 */
    sourceStructureSignature?: string;
    /** 结构快照溢出时冻结 owner 根语义与完整原文 HTML，避免延迟 mutation 改写旧代身份。 */
    sourceOverflowGenerationIdentity?: string;
    /** 有界结构快照溢出后，任一真实来源 mutation 都使当前译文失效。 */
    sourceStructureDirty?: boolean;
    /** 仅快捷方案使用；用于区分同一节点上的不同服务/模型/展示请求。 */
    translationInvocationIdentity?: string;
    /** runtime 为直接内联 run 创建的临时 wrapper；所有退出路径都会移除。 */
    syntheticSegment: boolean;
    /** 显式翻译候选可穿过 body 直接子级的应用级 no-translate 外壳。 */
    allowTopLevelApplicationShell?: boolean;
    /** 自动发现的内置站点许可来源；不得降级为手动悬浮的宽泛外壳许可。 */
    applicationShellPolicyId?: string;
    /** 创建候选时的识别范围，恢复和宿主重挂沿用同一文本保护规则。 */
    scope?: TranslationScope;
    /** 添加加载指示器之前捕获的精确直接子节点。 */
    syntheticSourceNodes?: readonly ChildNode[];
    /** materialize 前的候选宿主；synthetic 解包后的熔断身份继续绑定到这里。 */
    syntheticHost?: HTMLElement;
    /** 翻译开始前的内联 style 属性，用于可条件恢复。 */
    originalStyleAttribute: string | null;
    /** 翻译开始前的 class 属性；恢复时避免留下空 class。 */
    originalClassAttribute: string | null;
    /** tooltip 内外的控件翻译没有 wrapper，用可恢复标记覆盖完整请求生命周期。 */
    originalTooltipTranslationAttribute?: string | null;
    /** 插件完成渲染后记录的 style 属性；undefined 表示尚未改动样式。 */
    renderedStyleAttribute?: string | null;
    /** 插件完成渲染后记录的 class 属性，用于过滤自身添加 bilingual class 的 mutation。 */
    renderedClassAttribute?: string | null;
    /** 翻译只改动原始 Text 节点，DOM 结构仍保持实时。 */
    textSlotsApplied?: boolean;
    /** 控件翻译直接修改原 Text 节点；恢复时需要把节点内容写回原值。 */
    originalTextValues: Array<{node: Text; value: string}>;
    /**
     * 按钮型 input 的标签存放在 value 属性而非 Text 节点里，译文只能整体改写属性。
     * 记录属性名、原值和插件写入的译文，使恢复原文只回滚插件自己的写入，
     * 宿主页在此期间改写过同一属性时保持宿主权威。
     * originalAbsent：option 无显式 label 时恢复要移除属性而不是留下空 label；
     * implicitOptionValue：无显式 value 的 option 已固化隐式提交值，终止请求时必须无损撤销。
     */
    controlValue?: {
        attribute: string;
        original: string;
        translated?: string;
        originalAbsent?: true;
        implicitOptionValue?: true;
    };
    /** 实时文本槽渲染器写入的精确值。 */
    translatedTextValues?: WeakMap<Text, string>;
    /** 单译文或控件渲染执行时可见且可翻译的 Text 节点。 */
    translatedTextNodes?: readonly Text[];
    /** 仅译文 content 的视觉替换槽；每个 host 的轻 DOM 仍保存宿主原 Text。 */
    singleTextSlotHosts?: Array<{host: HTMLElement; source: Text; sourceValue: string}>;
    controller: AbortController;
    spinner?: HTMLElement;
    /** 完成前已移除的 spinner，仅用于精确识别随后送达的 MutationRecord。 */
    settledSpinner?: HTMLElement;
    bilingualContent?: HTMLElement;
    /** 最后一次提交时译文位于来源之前；重挂沿用此快照，不读取后改的全局配置。 */
    bilingualBeforeSource?: boolean;
    /** 插件首次提交的可信译文模板；宿主改写当前 wrapper 时只从该离线模板重建。 */
    bilingualContentTemplate?: HTMLElement;
    /** 失败态的重试控件；用于区分扩展写入与宿主移除。 */
    retryWrapper?: HTMLElement;
    /** 双语 wrapper 最后一次由插件写入的 HTML，用于区分宿主重绘和插件自身 mutation。 */
    bilingualHTML?: string;
    /** 包含 class/lang/dir/translate 等外层属性的完整 wrapper 快照。 */
    bilingualOuterHTML?: string;
    /** 可在不再次访问 provider 的情况下，按当前安全 DOM 骨架重放的译文槽。 */
    bilingualReplay?: BilingualTranslationReplay;
    /** 本次翻译租用裁剪样式的候选节点或祖先节点。 */
    layoutOverrideElements?: Set<HTMLElement>;
    /** 为新启用的 line-clamp 或重挂行为而观察的有界 composed 祖先。 */
    layoutWatchElements?: Set<HTMLElement>;
    /** 双语布局租约生效期间保留的 Document/ShadowRoot 观察器。 */
    layoutObserverRoots?: Set<TranslationLayoutObserverRoot>;
    /**
     * 双语模式下因单行截断、紧凑裁切或按钮链接而改用单译文槽的正文 owner。
     * 显示切换始终保持单译文，仅在请求的展示模式为双语时登记原文提示。
     */
    compactSingle?: true;
    /** 交互控件无 bilingualReplay；显式快捷方案提交时在此保留模式覆盖标记。 */
    displayModeOverridden?: true;
    /** 显式模式覆盖或顶部条强制切换后记住的最新请求展示模式，防止后续非强制同步回弹。 */
    requestedDisplayMode?: TranslationDisplayMode;
}

export interface TranslationAttempt {
    state: TranslationState;
    generation: number;
}

/** 原文提示浮层的生命周期钩子；由登记提示的显示层注入，避免状态层直接依赖 UI 配置。 */
export interface CompactOriginalTooltipLifecycle {
    unregister: (owner: HTMLElement) => void;
    hide: (owner: HTMLElement) => void;
    cleanup: () => void;
}

export interface BilingualArtifactRejectionBudget {
    identity: string;
    overflowGenerationIdentity?: string;
    repairs: number;
    /** 内容/关键属性篡改跨 pointer 手势累计，防止宿主每次输入都重启反馈环。 */
    tamperRepairs: number;
    gesture: number;
    capitulated: boolean;
}

export type BilingualArtifactRepairResult =
    | 'repaired'
    /** 属性漂移：工件仍是本代译文，保留原样且不重写宿主 DOM。 */
    | 'tolerated'
    | 'rejected-after-write'
    | 'not-repairable'
    | 'capitulated';

export type TranslationStateChangeListener = (
    node: HTMLElement,
    state: TranslationState | undefined,
    previousState?: TranslationState,
) => void;

export const maxTranslationLayoutAncestorDepth = 16;
export const BILINGUAL_ARTIFACT_SELECTOR =
    '.fluent-read-bilingual-content[data-fr-translation-owned="true"]';
export const OWNED_SINGLE_TEXT_SOURCE_SELECTOR =
    '.fluent-read-single-slot[data-fr-translation-owned="true"][translate="no"]';
export const SINGLE_TEXT_SLOT_SELECTOR = '.fluent-read-single-slot[data-fr-translation-owned="true"]';
export const MAX_BILINGUAL_ARTIFACT_REPAIRS_PER_WINDOW = 3;
export const SOURCE_STRUCTURE_ATTRIBUTES = [
    'href', 'title', 'role', 'translate', 'lang', 'dir', 'contenteditable',
    'hidden', 'inert', 'aria-hidden', 'data-notranslate',
] as const;
export const SOURCE_STRUCTURE_NODE_BUDGET = 4096;
export const SOURCE_STRUCTURE_DEPTH_BUDGET = 128;
export const SOURCE_STRUCTURE_CHARACTER_BUDGET = 131_072;
export const SOURCE_STRUCTURE_OVERFLOW = 'overflow';
export const SOURCE_MUTATION_ANCESTOR_DEPTH_BUDGET = 512;
export const OUTPUT_OMITTED_TAGS = new Set(['iframe', 'object', 'script', 'style', 'template', 'xmp']);

export function getStylePropertyPriority(style: CSSStyleDeclaration, property: string): string {
    return typeof style.getPropertyPriority === "function" ? style.getPropertyPriority(property) : "";
}

export function getStylePropertyValue(style: CSSStyleDeclaration, property: string): string {
    return style.getPropertyValue(property) ?? "";
}
