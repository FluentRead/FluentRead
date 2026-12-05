/**
 * @file src/app/content/adoptedStyleSheetPool.ts
 * 文件职责：为同文档内的多个开放 ShadowRoot 提供基于 Constructable Stylesheets 的零拷贝共享样式表池，并在受限宿主环境自动降级回独立 style 节点。
 * 主要内容：维护单一文档级 CSSStyleSheet 实例并优先通过 adoptedStyleSheets 挂载，使外观更新在 O(1) 时间同步至全部 ShadowRoot；使用 WeakMap 与分批回收 WeakRef 防止持有已卸载宿主，并在卸载时精确移除自有样式且保留宿主原有样式表。
 * 模块边界：仅管理开放 ShadowRoot 的样式挂载、更新与卸载清理，不监听配置存储、不修改顶层 document 样式，也不触碰封闭 ShadowRoot。
 */

export interface AdoptedStyleSheetPoolOptions {
    styleId?: string;
    ownedAttribute?: string;
    createStyleSheet?: () => CSSStyleSheet | null;
}

const SWEEP_BATCH_SIZE = 16;

function createDefaultStyleSheet(ownerDocument: Document): CSSStyleSheet | null {
    const ctor = (ownerDocument.defaultView as (Window & {CSSStyleSheet?: typeof CSSStyleSheet}) | null)?.CSSStyleSheet
        ?? (globalThis as {CSSStyleSheet?: typeof CSSStyleSheet}).CSSStyleSheet;
    if (typeof ctor !== 'function') return null;
    try {
        const sheet = new ctor();
        return typeof sheet.replaceSync === 'function' ? sheet : null;
    } catch {
        return null;
    }
}

/** 跨开放 ShadowRoot 共享单一 CSSStyleSheet 的文档级样式池，不支持或只读代理时自动降级为 style 节点。 */
export class AdoptedStyleSheetPool {
    private readonly ownerDocument: Document;
    private readonly styleId: string;
    private readonly ownedAttribute: string;
    private sharedSheet: CSSStyleSheet | null;
    private currentCss: string;
    private disposed = false;

    private adoptedRoots = new WeakSet<ShadowRoot>();
    private readonly liveAdoptedRoots = new Set<WeakRef<ShadowRoot>>();
    private adoptedSweep: Iterator<WeakRef<ShadowRoot>> | undefined;

    private fallbackRoots = new WeakSet<ShadowRoot>();
    private fallbackStyles = new WeakMap<ShadowRoot, HTMLStyleElement>();
    private readonly liveFallbackStyles = new Set<WeakRef<HTMLStyleElement>>();
    private fallbackSweep: Iterator<WeakRef<HTMLStyleElement>> | undefined;

    constructor(ownerDocument: Document, initialCss: string, options: AdoptedStyleSheetPoolOptions = {}) {
        this.ownerDocument = ownerDocument;
        this.styleId = options.styleId ?? 'fluent-read-shadow-translation-styles';
        this.ownedAttribute = options.ownedAttribute ?? 'data-fr-translation-owned';
        this.currentCss = initialCss;
        const candidate = options.createStyleSheet
            ? options.createStyleSheet()
            : createDefaultStyleSheet(ownerDocument);
        if (candidate) {
            try {
                candidate.replaceSync(initialCss);
                this.sharedSheet = candidate;
            } catch {
                this.sharedSheet = null;
            }
        } else {
            this.sharedSheet = null;
        }
    }

    /** 是否已启用零拷贝共享 CSSStyleSheet。 */
    hasSharedStyleSheet(): boolean {
        return this.sharedSheet !== null;
    }

    /** 为指定开放 ShadowRoot 挂载共享样式表；只读或不支持 adoptedStyleSheets 时自动降级为 style 节点。 */
    attach(root: ShadowRoot): 'adopted' | 'style' | 'ignored' {
        if (this.disposed || root.ownerDocument !== this.ownerDocument) return 'ignored';
        if (this.sharedSheet && !this.fallbackRoots.has(root)) {
            if (this.tryAdopt(root, this.sharedSheet)) return 'adopted';
            this.fallbackRoots.add(root);
        }
        this.attachFallbackStyle(root);
        return 'style';
    }

    /** 更新样式内容：共享表以 O(1) 一次 replaceSync 同步全部已挂载 ShadowRoot，降级节点同步更新文本。 */
    updateCss(nextCss: string): void {
        if (this.disposed || nextCss === this.currentCss) return;
        this.currentCss = nextCss;
        if (this.sharedSheet) {
            try {
                this.sharedSheet.replaceSync(nextCss);
            } catch {
                // 共享表同步失败时保留旧表，避免抛错中断配置订阅。
            }
        }
        this.liveFallbackStyles.forEach((reference) => {
            const shadowStyle = reference.deref();
            if (shadowStyle) shadowStyle.textContent = nextCss;
            else this.liveFallbackStyles.delete(reference);
        });
    }

    /** 卸载并清理全部开放 ShadowRoot 中的共享样式表与降级 style 节点，保留宿主自身样式。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        const sheet = this.sharedSheet;
        if (sheet) {
            this.liveAdoptedRoots.forEach((reference) => {
                const root = reference.deref();
                if (!root) return;
                try {
                    if (Array.isArray(root.adoptedStyleSheets) && root.adoptedStyleSheets.includes(sheet)) {
                        root.adoptedStyleSheets = root.adoptedStyleSheets.filter((item) => item !== sheet);
                    }
                } catch {
                    // 宿主已冻结或代理拒绝修改时忽略清理异常。
                }
            });
        }
        this.liveAdoptedRoots.clear();
        this.adoptedSweep = undefined;
        this.adoptedRoots = new WeakSet();

        this.liveFallbackStyles.forEach((reference) => reference.deref()?.remove());
        this.liveFallbackStyles.clear();
        this.fallbackSweep = undefined;
        this.fallbackStyles = new WeakMap();
        this.fallbackRoots = new WeakSet();
        this.sharedSheet = null;
    }

    private tryAdopt(root: ShadowRoot, sheet: CSSStyleSheet): boolean {
        try {
            const existing = root.adoptedStyleSheets;
            if (!Array.isArray(existing)) return false;
            if (existing.includes(sheet)) {
                if (!this.adoptedRoots.has(root)) {
                    this.sweepAdoptedRefs();
                    this.adoptedRoots.add(root);
                    this.liveAdoptedRoots.add(new WeakRef(root));
                }
                return true;
            }
            const nextSheets = [...existing, sheet];
            root.adoptedStyleSheets = nextSheets;
            if (!Array.isArray(root.adoptedStyleSheets) || !root.adoptedStyleSheets.includes(sheet)) {
                return false;
            }
            if (!this.adoptedRoots.has(root)) {
                this.sweepAdoptedRefs();
                this.adoptedRoots.add(root);
                this.liveAdoptedRoots.add(new WeakRef(root));
            }
            return true;
        } catch {
            return false;
        }
    }

    private attachFallbackStyle(root: ShadowRoot): void {
        let shadowStyle = this.fallbackStyles.get(root);
        if (!shadowStyle) {
            this.sweepFallbackRefs();
            shadowStyle = root.ownerDocument.createElement('style');
            shadowStyle.id = this.styleId;
            shadowStyle.setAttribute(this.ownedAttribute, 'true');
            this.fallbackStyles.set(root, shadowStyle);
            this.liveFallbackStyles.add(new WeakRef(shadowStyle));
        }
        if (shadowStyle.textContent !== this.currentCss) shadowStyle.textContent = this.currentCss;
        if (shadowStyle.parentNode !== root) root.appendChild(shadowStyle);
    }

    private sweepAdoptedRefs(): void {
        this.adoptedSweep ??= this.liveAdoptedRoots.values();
        for (let count = 0; count < SWEEP_BATCH_SIZE; count += 1) {
            const step = this.adoptedSweep.next();
            if (step.done) {
                this.adoptedSweep = undefined;
                break;
            }
            if (!step.value.deref()) this.liveAdoptedRoots.delete(step.value);
        }
    }

    private sweepFallbackRefs(): void {
        this.fallbackSweep ??= this.liveFallbackStyles.values();
        for (let count = 0; count < SWEEP_BATCH_SIZE; count += 1) {
            const step = this.fallbackSweep.next();
            if (step.done) {
                this.fallbackSweep = undefined;
                break;
            }
            if (!step.value.deref()) this.liveFallbackStyles.delete(step.value);
        }
    }
}
