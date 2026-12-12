/**
 * @file src/features/full-page-translation/content/visibilityAnchor.ts
 * 文件职责：为全文翻译候选选择可供 IntersectionObserver 观察的实际布局盒。
 * 主要内容：优先使用候选自身，缺少布局盒时按文档顺序寻找非扩展后代，并优先进入开放 ShadowRoot；异常或不可用布局不阻断查找。
 * 模块边界：只读取候选的 DOM 与布局，不创建观察器、不更改 DOM、不调度或翻译；调用方负责无锚点时的回退。
 */
import {asHTMLElement} from './mutationObservation';
import {TRANSLATION_ARTIFACT_SELECTOR, withCoreReadCache} from './translationStability';

function hasIntersectionLayoutBox(element: HTMLElement, boxCache?: WeakMap<HTMLElement, boolean>): boolean {
    const cached = boxCache?.get(element);
    if (cached !== undefined) return cached;
    let hasBox = false;
    if (typeof element.getClientRects === "function") {
        try {
            const rects = element.getClientRects();
            for (let index = 0; index < rects.length; index += 1) {
                const rect = rects[index];
                if (rect && rect.width > 0 && rect.height > 0) {
                    hasBox = true;
                    break;
                }
            }
        } catch {
            // 脱离文档或自定义元素在重建布局时可能抛出异常。
        }
    }
    boxCache?.set(element, hasBox);
    return hasBox;
}

/**
 * IntersectionObserver 无法可靠唤醒不生成布局盒的目标，典型情况是
 * `display: contents`。候选自身有布局盒时优先使用自身，否则按文档顺序遍历
 * 非扩展后代；找不到锚点时由调用方直接排队，并继续受全文 drain 并发限制。
 */
export function resolveFullPageVisibilityAnchor(
    candidate: HTMLElement,
    boxCache?: WeakMap<HTMLElement, boolean>,
): HTMLElement | null {
    if (hasIntersectionLayoutBox(candidate, boxCache)) return candidate;

    const pending: Element[] = [];
    const pushChildrenInReverse = (container: ParentNode) => {
        for (let index = container.children.length - 1; index >= 0; index -= 1) {
            // 本轮索引严格位于原生集合长度内，读取期间没有会改写 DOM 的回调。
            pending.push(container.children.item(index)!);
        }
    };
    pushChildrenInReverse(candidate);

    while (pending.length > 0) {
        const element = pending.pop();
        if (!element || element.matches(TRANSLATION_ARTIFACT_SELECTOR)) continue;
        const htmlElement = asHTMLElement(element);
        if (htmlElement && hasIntersectionLayoutBox(htmlElement, boxCache)) return htmlElement;

        // open Shadow DOM 既作为独立观察根参与全文翻译，也可能是宿主唯一的渲染盒。
        // 先压入 light DOM 子节点，使 LIFO 顺序优先访问 shadow 子节点。
        pushChildrenInReverse(element);
        if (element.shadowRoot) pushChildrenInReverse(element.shadowRoot);
    }
    return null;
}

export interface DeferredVisibilityBinding<K, C> {
    readonly key: K;
    readonly candidate: C;
}

let activeVisibilityQueue: DeferredVisibilityBinding<unknown, unknown>[] | null = null;

/** 发现时间片活跃时暂存候选绑定，推迟至时间片末的纯读批次统一测量布局盒。 */
export function enqueueDeferredVisibilityBinding<K, C>(key: K, candidate: C): boolean {
    if (!activeVisibilityQueue) return false;
    activeVisibilityQueue.push({key, candidate});
    return true;
}

/** 同一 key 在时间片内被新候选替换前，立即冲刷其待绑定记录，保持观察顺序一致。 */
export function flushDeferredVisibilityBindingForKey<K, C>(
    key: K,
    bind: (key: K, candidate: C) => void,
): void {
    const queue = activeVisibilityQueue;
    if (!queue?.length) return;
    activeVisibilityQueue = null;
    try {
        for (let index = 0; index < queue.length;) {
            const entry = queue[index]!;
            if (entry.key !== key) {
                index += 1;
                continue;
            }
            queue.splice(index, 1);
            bind(entry.key as K, entry.candidate as C);
        }
    } finally {
        activeVisibilityQueue = queue;
    }
}

/** 在时间片内收集延迟可见性绑定，并在结束时共用单次 boxCache 批量解析锚点。 */
export function runDeferredVisibilityDiscovery<K, C>(
    run: () => void,
    flush: (bindings: readonly DeferredVisibilityBinding<K, C>[], boxCache: WeakMap<HTMLElement, boolean>) => void,
): void {
    const queue: DeferredVisibilityBinding<unknown, unknown>[] = [];
    const previous = activeVisibilityQueue;
    activeVisibilityQueue = queue;
    try {
        run();
    } finally {
        activeVisibilityQueue = previous;
    }
    if (queue.length > 0) {
        flush(queue as DeferredVisibilityBinding<K, C>[], new WeakMap<HTMLElement, boolean>());
    }
}

interface PinnedDiscoveryReadCacheHandle {
    run<T>(callback: () => T): T;
    invalidate(): void;
    release(): void;
}

type DiscoveryCacheableCore = {
    createPinnedReadCache?: () => PinnedDiscoveryReadCacheHandle;
    withSynchronousReadCache?: <T>(callback: (invalidate: () => void) => T) => T;
};

const sessionDiscoveryReadCaches = new WeakMap<object, {readonly core: object; readonly handle: PinnedDiscoveryReadCacheHandle}>();

/** 按会话与当前 core 实例复用跨时间片只读缓存；core 切换时自动释放旧缓存。 */
export function getSessionDiscoveryReadCache(owner: object, core: DiscoveryCacheableCore): PinnedDiscoveryReadCacheHandle {
    const existing = sessionDiscoveryReadCaches.get(owner);
    if (existing && existing.core === core) return existing.handle;
    existing?.handle.release();
    const handle: PinnedDiscoveryReadCacheHandle = typeof core.createPinnedReadCache === 'function'
        ? core.createPinnedReadCache()
        : {
            run: <T>(callback: () => T) => withCoreReadCache(core as Parameters<typeof withCoreReadCache>[0], () => callback()),
            invalidate: () => undefined,
            release: () => undefined,
        };
    sessionDiscoveryReadCaches.set(owner, {core, handle});
    return handle;
}

export function invalidateSessionDiscoveryReadCache(owner: object | undefined): void {
    if (owner) sessionDiscoveryReadCaches.get(owner)?.handle.invalidate();
}

export function releaseSessionDiscoveryReadCache(owner: object): void {
    const cached = sessionDiscoveryReadCaches.get(owner);
    if (!cached) return;
    cached.handle.release();
    sessionDiscoveryReadCaches.delete(owner);
}
