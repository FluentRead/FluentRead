/**
 * @file src/features/full-page-translation/content/state/layoutOverrides.ts
 * 文件职责：管理翻译目标及祖先节点上的可逆共享布局样式租约、宿主样式基线对账与高度边界释放。
 * 主要内容：维护 sharedLayoutOverrides 弱表与样式版本号，导出布局测量同步、租约获取/释放/对账、高度覆盖撤回以及 composed 祖先链与观察根收集函数。
 * 模块边界：不拥有 MutationObserver 或微任务刷新队列；当检测到租约 owner 已脱离文档时通过传入的回调交回 state.ts 执行安全丢弃，避免循环依赖。
 */
import {getComposedParent, type TranslationLayoutMeasurements} from '@/src/core/translation/public';
import {
    getStylePropertyPriority,
    getStylePropertyValue,
    maxTranslationLayoutAncestorDepth,
    type SharedTranslationLayoutOverride,
    type TranslationLayoutObserverRoot,
    type TranslationLayoutStyleOverride,
    type TranslationState,
} from './types';
import {
    activeRefsByNode,
    refreshOwnershipIndex,
    states,
    trackActiveNode,
} from './ownershipIndex';

export const sharedLayoutOverrides = new WeakMap<HTMLElement, SharedTranslationLayoutOverride>();
// 同步布局批次只在真实样式写入或发现宿主改写后失效；共享租约新增 owner 不改布局。
let layoutStyleVersion = 0;
const layoutMeasurementVersions = new WeakMap<TranslationLayoutMeasurements, number>();

export function getLayoutStyleVersion(): number {
    return layoutStyleVersion;
}

export function bumpLayoutStyleVersion(): void {
    layoutStyleVersion += 1;
}

export function synchronizeTranslationLayoutMeasurements(measurements: TranslationLayoutMeasurements): void {
    if (layoutMeasurementVersions.get(measurements) === layoutStyleVersion) return;
    measurements.invalidate();
    layoutMeasurementVersions.set(measurements, layoutStyleVersion);
}

export function restoreSharedTranslationLayoutOverride(
    element: HTMLElement,
    override: SharedTranslationLayoutOverride,
): void {
    layoutStyleVersion += 1;
    if (override.canRestoreExactStyleAttribute &&
        element.getAttribute("style") === override.renderedStyleAttribute) {
        if (override.originalStyleAttribute === null) element.removeAttribute("style");
        else element.setAttribute("style", override.originalStyleAttribute);
    } else {
        override.properties.forEach((property) => {
            const currentValue = getStylePropertyValue(element.style, property.property);
            const currentPriority = getStylePropertyPriority(element.style, property.property);
            if (currentValue !== property.appliedValue || currentPriority !== property.appliedPriority) return;
            if (property.originalValue) {
                element.style.setProperty(
                    property.property,
                    property.originalValue,
                    property.originalPriority,
                );
            } else {
                element.style.removeProperty(property.property);
            }
        });
        if (override.originalStyleAttribute === null && element.getAttribute("style") === "") {
            element.removeAttribute("style");
        }
    }
    sharedLayoutOverrides.delete(element);
}

export function liveSharedTranslationLayoutOverride(
    element: HTMLElement,
    onDisconnectedOwner: (owner: HTMLElement, state: TranslationState) => void,
): SharedTranslationLayoutOverride | undefined {
    let override = sharedLayoutOverrides.get(element);
    if (!override) return undefined;
    const disconnectedOwners: HTMLElement[] = [];
    override.owners.forEach((ref) => {
        const owner = ref.deref();
        if (!owner || !states.has(owner)) override?.owners.delete(ref);
        else if (!owner.isConnected) disconnectedOwners.push(owner);
    });
    disconnectedOwners.forEach((owner) => {
        // 丢弃前一个 owner 会同步触发 abort 监听；宿主可能在回调中重新接入后续节点。
        if (owner.isConnected) return;
        const state = states.get(owner);
        if (state) {
            if (state.phase === 'loading' && !state.controller.signal.aborted) state.layoutDetachedDiscard = true;
            onDisconnectedOwner(owner, state);
        }
    });
    override = sharedLayoutOverrides.get(element);
    if (!override) return undefined;
    if (override.owners.size > 0) return override;
    restoreSharedTranslationLayoutOverride(element, override);
    return undefined;
}

export function translationLayoutAncestorChain(owner: HTMLElement): HTMLElement[] {
    const ancestors: HTMLElement[] = [];
    let current = getComposedParent(owner);
    let depth = 0;
    while (current && current !== owner.ownerDocument.body && depth < maxTranslationLayoutAncestorDepth) {
        depth += 1;
        const HTMLElementConstructor = current.ownerDocument.defaultView?.HTMLElement;
        if (HTMLElementConstructor && current instanceof HTMLElementConstructor) {
            ancestors.push(current as HTMLElement);
        }
        current = getComposedParent(current);
    }
    return ancestors;
}

export function translationLayoutObserverRoots(
    owner: HTMLElement,
    watchElements: ReadonlySet<HTMLElement>,
): Set<TranslationLayoutObserverRoot> {
    const roots = new Set<TranslationLayoutObserverRoot>();
    for (const element of [owner, ...watchElements]) {
        let current: Node | null = element;
        while (current) {
            const root = current.getRootNode();
            if (root.nodeType === 9) {
                roots.add(root as Document);
                break;
            }
            if (root.nodeType !== 11 || !("host" in root)) break;
            const shadowRoot = root as ShadowRoot;
            if (roots.has(shadowRoot)) break;
            roots.add(shadowRoot);
            current = shadowRoot.host;
        }
    }
    return roots;
}

export function releaseTranslationLayoutOverride(
    owner: HTMLElement,
    state: TranslationState,
    element: HTMLElement,
): void {
    const override = sharedLayoutOverrides.get(element);
    const ownerRef = activeRefsByNode.get(owner);
    if (override && ownerRef) override.owners.delete(ownerRef);
    if (override) {
        // 与共享观察器相同，只需找到一个存活租户就能确认还不能恢复样式。
        // 批量恢复同一裁剪容器的段落时，不能为每个段落重新扫描所有兄弟。
        for (const ref of override.owners) {
            const candidate = ref.deref();
            if (candidate && states.has(candidate)) break;
            override.owners.delete(ref);
        }
    }
    const restored = override?.owners.size === 0;
    if (restored) restoreSharedTranslationLayoutOverride(element, override!);
    state.layoutOverrideElements?.delete(element);
}

/**
 * 租用一个宿主元素的截断属性。首个所有者记录并应用覆盖，后续所有者共享该租约，
 * 因此恢复一个段落不会隐藏共用同一裁剪容器的已翻译兄弟段落。
 */
export function acquireSharedTranslationLayoutOverride(
    owner: HTMLElement,
    element: HTMLElement,
    overrides: readonly TranslationLayoutStyleOverride[],
    onDisconnectedOwner: (owner: HTMLElement, state: TranslationState) => void,
): boolean {
    const state = states.get(owner);
    if (!state) return false;
    const ownerRef = trackActiveNode(owner);

    const existing = liveSharedTranslationLayoutOverride(element, onDisconnectedOwner);
    if (existing) {
        // 同一容器可能先解除 line-clamp，插入译文后才暴露固定高度；追加缺失属性，
        // 保留首个所有者的快照，不能把扩展已写入的样式重新当成宿主原样式。
        if (element.getAttribute("style") !== existing.renderedStyleAttribute) {
            existing.canRestoreExactStyleAttribute = false;
            layoutStyleVersion += 1;
        }
        overrides.filter(({property}) => !existing.properties.some((item) => item.property === property))
            .forEach(({property, value, priority}) => {
                const originalValue = getStylePropertyValue(element.style, property);
                const originalPriority = getStylePropertyPriority(element.style, property);
                layoutStyleVersion += 1;
                element.style.setProperty(property, value, priority);
                existing.properties.push({
                    property, overrideValue: value, overridePriority: priority, originalValue, originalPriority,
                    appliedValue: getStylePropertyValue(element.style, property),
                    appliedPriority: getStylePropertyPriority(element.style, property),
                });
            });
        existing.renderedStyleAttribute = element.getAttribute("style");
        existing.owners.add(ownerRef);
        (state.layoutOverrideElements ??= new Set()).add(element);
        refreshOwnershipIndex(owner, state);
        return true;
    }

    const originalStyleAttribute = element.getAttribute("style");
    const properties = overrides.map(({property, value, priority}) => {
        const originalValue = getStylePropertyValue(element.style, property);
        const originalPriority = getStylePropertyPriority(element.style, property);
        layoutStyleVersion += 1;
        element.style.setProperty(property, value, priority);
        return {
            property,
            overrideValue: value,
            overridePriority: priority,
            originalValue,
            originalPriority,
            appliedValue: getStylePropertyValue(element.style, property),
            appliedPriority: getStylePropertyPriority(element.style, property),
        };
    });
    const override: SharedTranslationLayoutOverride = {
        originalStyleAttribute,
        renderedStyleAttribute: element.getAttribute("style"),
        properties,
        owners: new Set([ownerRef]),
        canRestoreExactStyleAttribute: true,
    };
    sharedLayoutOverrides.set(element, override);
    (state.layoutOverrideElements ??= new Set()).add(element);
    refreshOwnershipIndex(owner, state);
    return true;
}

/** 仅在 style 属性精确相等时视为扩展写入，使同一微任务中的宿主页写入保持权威。 */
export function isTranslationLayoutOverrideMutation(element: HTMLElement): boolean {
    const override = sharedLayoutOverrides.get(element);
    return Boolean(override && element.getAttribute("style") === override.renderedStyleAttribute);
}

/** 先以宿主页样式写入为新基线，再让所有活动双语 wrapper 继续保持无截断。 */
export function reconcileSharedTranslationLayoutOverrides(
    owner: HTMLElement,
    onDisconnectedOwner: (owner: HTMLElement, state: TranslationState) => void,
): boolean {
    const state = states.get(owner);
    if (!state) return false;
    for (const element of state.layoutOverrideElements ?? []) {
        const override = liveSharedTranslationLayoutOverride(element, onDisconnectedOwner);
        if (!override) continue;
        if (!element.isConnected || (element !== owner &&
            !state.layoutWatchElements?.has(element) && !element.contains(owner))) return false;

        if (element.getAttribute("style") !== override.renderedStyleAttribute) {
            override.canRestoreExactStyleAttribute = false;
            layoutStyleVersion += 1;
        }
        override.properties.forEach((property) => {
            const currentValue = getStylePropertyValue(element.style, property.property);
            const currentPriority = getStylePropertyPriority(element.style, property.property);
            if (currentValue === property.appliedValue && currentPriority === property.appliedPriority) return;
            property.originalValue = currentValue;
            property.originalPriority = currentPriority;
            layoutStyleVersion += 1;
            element.style.setProperty(
                property.property,
                property.overrideValue,
                property.overridePriority,
            );
            property.appliedValue = getStylePropertyValue(element.style, property.property);
            property.appliedPriority = getStylePropertyPriority(element.style, property.property);
        });
        override.renderedStyleAttribute = element.getAttribute("style");
    }
    return true;
}

/** 宿主把容器改为滚动/定位边界或媒体混合容器时，撤销高度及其配对的 flow-root 覆盖，保留同一容器的截断租约。 */
export function releaseTranslationHeightOverride(element: HTMLElement): void {
    const override = sharedLayoutOverrides.get(element);
    const releasedProperties = override?.properties.filter(
        (item) => item.property === "height" || item.property === "display",
    );
    if (!override || !releasedProperties?.length) return;
    layoutStyleVersion += 1;
    if (element.getAttribute("style") !== override.renderedStyleAttribute) {
        override.canRestoreExactStyleAttribute = false;
    }
    for (const property of releasedProperties) {
        if (getStylePropertyValue(element.style, property.property) === property.appliedValue &&
            getStylePropertyPriority(element.style, property.property) === property.appliedPriority) {
            if (property.originalValue) {
                element.style.setProperty(property.property, property.originalValue, property.originalPriority);
            } else {
                element.style.removeProperty(property.property);
            }
        }
    }
    override.properties = override.properties.filter(
        (item) => item.property !== "height" && item.property !== "display",
    );
    override.renderedStyleAttribute = element.getAttribute("style");
    if (override.properties.length > 0) return;
    override.owners.forEach((ref) => {
        const owner = ref.deref();
        const state = owner ? states.get(owner) : undefined;
        if (owner && state) {
            state.layoutOverrideElements?.delete(element);
            refreshOwnershipIndex(owner, state);
        }
    });
    restoreSharedTranslationLayoutOverride(element, override);
}
