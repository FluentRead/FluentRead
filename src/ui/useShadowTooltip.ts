/**
 * @file src/ui/useShadowTooltip.ts
 * 文件职责：为运行在普通扩展页或 Shadow DOM 内的 Element Plus ElTooltip 信息提示组件提供共享的 teleported 判定、悬停驻留、键盘聚焦回退防重开与 Escape 关闭原语。
 * 主要内容：定义 ShadowTooltipInstance、ShadowTooltipOptions 与 ShadowTooltipHandle，在挂载时检测触发元素是否位于 ShadowRoot 内以决定 teleported，并统一封装 openFromFocus、onTriggerBlur、onTriggerEscape、onContentEnter、onContentLeave 与 onTooltipHide 回调。
 * 模块边界：本文件属于共享 UI 组合逻辑层，仅依赖 Vue 响应式与 DOM 节点类型判定，不直接绑定 Element Plus 运行时、不读取配置、不触碰业务数据。
 */

import {onMounted, ref, type Ref} from 'vue';

export interface ShadowTooltipInstance {
  onOpen?: (event?: FocusEvent) => void;
  onClose?: () => void;
  hide?: () => void;
}

export interface ShadowTooltipOptions<T extends ShadowTooltipInstance = ShadowTooltipInstance> {
  /** 触发按钮模板 ref，挂载时用于检测是否位于 ShadowRoot 内。 */
  trigger: Ref<HTMLButtonElement | null>;
  /** ElTooltip 组件实例模板 ref，用于焦点打开、失焦关闭与 Escape 隐藏。 */
  tooltip: Ref<T | undefined>;
  /** 提示浮层根节点的 CSS 选择器（例如 .fluentread-field-help-popper），用于阻止焦点从浮层返回触发器时重复打开。 */
  popperSelector: string;
  /** 挂载前 teleported 的初始值；ShadowRoot 场景默认 false，页面统计卡片场景可传入 true。 */
  defaultTeleported?: boolean;
}

export interface ShadowTooltipHandle {
  teleported: Ref<boolean>;
  contentHovered: Ref<boolean>;
  openFromFocus: (event: FocusEvent) => void;
  onTriggerBlur: () => void;
  onTriggerEscape: () => void;
  onContentEnter: () => void;
  onContentLeave: () => void;
  onTooltipHide: () => void;
}

export function useShadowTooltip<T extends ShadowTooltipInstance = ShadowTooltipInstance>(
  options: ShadowTooltipOptions<T>,
): ShadowTooltipHandle {
  const teleported = ref(options.defaultTeleported ?? false);
  const contentHovered = ref(false);

  onMounted(() => {
    const root = options.trigger.value?.getRootNode?.();
    teleported.value = !(typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot);
  });

  function openFromFocus(event: FocusEvent): void {
    if (
      typeof Element !== 'undefined'
      && event.relatedTarget instanceof Element
      && event.relatedTarget.closest(options.popperSelector)
    ) {
      return;
    }
    options.tooltip.value?.onOpen?.(event);
  }

  function onTriggerBlur(): void {
    if (!contentHovered.value) options.tooltip.value?.onClose?.();
  }

  function onTriggerEscape(): void {
    options.tooltip.value?.hide?.();
  }

  function onContentEnter(): void {
    contentHovered.value = true;
  }

  function onContentLeave(): void {
    contentHovered.value = false;
  }

  function onTooltipHide(): void {
    contentHovered.value = false;
  }

  return {
    teleported,
    contentHovered,
    openFromFocus,
    onTriggerBlur,
    onTriggerEscape,
    onContentEnter,
    onContentLeave,
    onTooltipHide,
  };
}
