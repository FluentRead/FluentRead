/**
 * @file src/app/document-translation/composables/useDocumentFocusAndMenus.ts
 * 文件职责：管理文档工作台的工具栏分裂菜单开关、专注阅读模式与全屏联动、快捷键切换侧边栏/对比模式以及底部轻提示定时器。
 * 主要内容：导出 useDocumentFocusAndMenus composable，提供 closeActionMenus、toggleActionMenu、handleActionMenuOutsidePointer、setFocusMode、leaveFocusOnEscape、leaveFocusWithFullscreen、clearTaskbarToast 与 showTaskbarToast。
 * 模块边界：仅处理 UI 菜单状态、全屏/键盘交互与 toast 计时器清理，不执行文档解析、翻译或持久化操作。
 */
import {ref, type Ref} from 'vue';
import type {DocumentRenderMode} from '@/src/app/document-translation';

export interface UseDocumentFocusAndMenusOptions {
  translateSplitRef: Ref<HTMLElement | null>;
  downloadSplitRef: Ref<HTMLElement | null>;
  hasParsedDocument: () => boolean;
  hasOpenModalDialog: () => boolean;
  sidebarOpen: Ref<boolean>;
  previewMode: Ref<'source' | DocumentRenderMode>;
  canCompare: () => boolean;
  downloadNotice: Ref<string>;
  isDisposed: () => boolean;
}

export function useDocumentFocusAndMenus(options: UseDocumentFocusAndMenusOptions) {
  const openActionMenu = ref<'translate' | 'download' | null>(null);
  const focusMode = ref(false);
  let taskbarToastTimer: ReturnType<typeof setTimeout> | undefined;

  function closeActionMenus(): void {
    openActionMenu.value = null;
  }

  function toggleActionMenu(menu: 'translate' | 'download'): void {
    openActionMenu.value = openActionMenu.value === menu ? null : menu;
  }

  function handleActionMenuOutsidePointer(event: Event): void {
    if (!openActionMenu.value) return;
    const target = event.target as Node | null;
    if (
      target
      && (options.translateSplitRef.value?.contains?.(target) || options.downloadSplitRef.value?.contains?.(target))
    ) return;
    closeActionMenus();
  }

  function setFocusMode(value: boolean): void {
    focusMode.value = value;
    try {
      if (value) void window.document.documentElement.requestFullscreen?.()?.catch(() => undefined);
      else if (window.document.fullscreenElement) void window.document.exitFullscreen?.()?.catch(() => undefined);
    } catch { /* 浏览器不允许全屏时仍然隐藏控件。 */ }
  }

  function leaveFocusOnEscape(event: KeyboardEvent): void {
    if (event.defaultPrevented) return;
    if (event.key === 'Escape' && openActionMenu.value) {
      event.preventDefault();
      closeActionMenus();
      return;
    }
    if (event.key === 'Escape' && focusMode.value) {
      setFocusMode(false);
      return;
    }
    if (!options.hasParsedDocument()) return;
    const active = window.document?.activeElement as HTMLElement | null;
    const role = active?.getAttribute?.('role');
    if (
      active
      && (active.tagName === 'INPUT'
        || active.tagName === 'TEXTAREA'
        || active.tagName === 'SELECT'
        || active.isContentEditable
        || role === 'textbox'
        || role === 'combobox')
    ) return;
    if (options.hasOpenModalDialog() || Boolean(window.document?.querySelector?.('dialog[open]'))) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'b') {
      event.preventDefault();
      options.sidebarOpen.value = !options.sidebarOpen.value;
      return;
    }
    const digit = event.code === 'Digit1' || event.key === '1'
      ? '1'
      : event.code === 'Digit2' || event.key === '2'
        ? '2'
        : event.code === 'Digit3' || event.key === '3'
          ? '3'
          : '';
    if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && options.canCompare() && digit) {
      event.preventDefault();
      options.previewMode.value = digit === '1' ? 'source' : digit === '2' ? 'bilingual' : 'translated';
    }
  }

  function leaveFocusWithFullscreen(): void {
    if (!window.document.fullscreenElement && focusMode.value) focusMode.value = false;
  }

  function clearTaskbarToast(): void {
    if (taskbarToastTimer !== undefined) {
      clearTimeout(taskbarToastTimer);
      taskbarToastTimer = undefined;
    }
    options.downloadNotice.value = '';
  }

  function showTaskbarToast(message: string, autoHideMs = 6000): void {
    if (taskbarToastTimer !== undefined) {
      clearTimeout(taskbarToastTimer);
      taskbarToastTimer = undefined;
    }
    options.downloadNotice.value = message;
    if (autoHideMs > 0) {
      taskbarToastTimer = setTimeout(() => {
        taskbarToastTimer = undefined;
        if (!options.isDisposed() && options.downloadNotice.value === message) options.downloadNotice.value = '';
      }, autoHideMs);
    }
  }

  return {
    openActionMenu,
    focusMode,
    closeActionMenus,
    toggleActionMenu,
    handleActionMenuOutsidePointer,
    setFocusMode,
    leaveFocusOnEscape,
    leaveFocusWithFullscreen,
    clearTaskbarToast,
    showTaskbarToast,
  };
}
