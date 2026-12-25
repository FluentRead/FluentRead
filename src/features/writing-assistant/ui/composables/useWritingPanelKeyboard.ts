/**
 * @file src/features/writing-assistant/ui/composables/useWritingPanelKeyboard.ts
 * 文件职责：封装写作助手面板的初始焦点选择、输入框 Enter 发送快捷键以及面板级 Ctrl/Cmd+Enter、Escape 分层收起与 Tab 焦点环绕逻辑。
 * 主要内容：导出 useWritingPanelKeyboard，处理输入法组合态（isComposing/keyCode 229）避让、ShadowRoot 兼容的焦点循环及菜单/上下文抽屉/编辑态的优先级退出。
 * 模块边界：仅操作焦点与键盘事件路由，不直接发起请求或修改业务数据，所有动作通过回调参数委托给宿主组件。
 */
import {nextTick, type Ref} from 'vue';

export interface WritingPanelKeyboardOptions {
  panel: Ref<HTMLElement | undefined>;
  instructionInput: Ref<HTMLTextAreaElement | undefined>;
  setupPrimaryBtn: Ref<HTMLButtonElement | undefined>;
  moreTrigger: Ref<HTMLButtonElement | undefined>;
  insertToggleBtn: Ref<HTMLButtonElement | undefined>;
  isDisposed: () => boolean;
  isActive: () => boolean;
  showSetupCard: Ref<boolean>;
  languagePickerOpen: Ref<boolean>;
  headerMenuOpen: Ref<boolean>;
  insertOptionsOpen: Ref<boolean>;
  contextOpen: Ref<boolean>;
  editing: Ref<boolean>;
  busy: Ref<boolean>;
  hasDraft: Ref<boolean>;
  result: Ref<string>;
  instruction: Ref<string>;
  hasApplyDraft: () => boolean;
  closeLanguagePicker: (restoreFocus?: boolean) => void;
  submitComposer: () => void;
  applyPrimary: () => void;
  copyPrimary: () => void;
  stop: () => void;
  closePanel: () => void;
}

export function useWritingPanelKeyboard(options: WritingPanelKeyboardOptions) {
  function focusInitialTarget() {
    if (
      options.isDisposed()
      || !options.isActive()
      || options.headerMenuOpen.value
      || options.languagePickerOpen.value
      || options.insertOptionsOpen.value
    ) return;
    if (options.showSetupCard.value) {
      options.setupPrimaryBtn.value?.focus({preventScroll: true});
      return;
    }
    if (options.instructionInput.value && !options.instructionInput.value.disabled) {
      options.instructionInput.value.focus({preventScroll: true});
      return;
    }
    options.panel.value?.focus({preventScroll: true});
  }

  function onPopoverPositioned() {
    void nextTick(focusInitialTarget);
  }

  function handleComposerKeydown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      options.submitComposer();
    }
  }

  function handlePanelKeydown(event: KeyboardEvent) {
    event.stopPropagation();
    if (event.isComposing || event.keyCode === 229) return;
    if (
      (event.metaKey || event.ctrlKey)
      && event.key === 'Enter'
      && options.hasDraft.value
      && !options.busy.value
      && options.result.value.trim()
      && !options.instruction.value.trim()
    ) {
      event.preventDefault();
      if (options.hasApplyDraft()) options.applyPrimary();
      else options.copyPrimary();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (options.languagePickerOpen.value) {
        options.closeLanguagePicker(true);
        return;
      }
      if (options.headerMenuOpen.value) {
        options.headerMenuOpen.value = false;
        options.moreTrigger.value?.focus({preventScroll: true});
        return;
      }
      if (options.insertOptionsOpen.value) {
        options.insertOptionsOpen.value = false;
        options.insertToggleBtn.value?.focus({preventScroll: true});
        return;
      }
      if (options.contextOpen.value) {
        options.contextOpen.value = false;
        return;
      }
      if (options.editing.value) {
        options.editing.value = false;
        return;
      }
      if (options.busy.value) {
        options.stop();
        return;
      }
      options.closePanel();
      return;
    }

    if (event.key === 'Tab' && options.panel.value) {
      const focusables = [...options.panel.value.querySelectorAll<HTMLElement>(
        'button:not(:disabled):not([tabindex="-1"]), textarea:not(:disabled):not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"]):not(:disabled)',
      )].filter(el => el.offsetParent !== null || el.getClientRects?.().length > 0 || el === options.instructionInput.value);
      if (!focusables.length) {
        event.preventDefault();
        options.panel.value.focus({preventScroll: true});
        return;
      }
      const root = options.panel.value.getRootNode() as Document | ShadowRoot;
      const activeEl = root.activeElement as HTMLElement | null;
      const currentIdx = activeEl ? focusables.indexOf(activeEl) : -1;
      if (event.shiftKey) {
        if (currentIdx <= 0) {
          event.preventDefault();
          focusables[focusables.length - 1].focus({preventScroll: true});
        }
      } else if (currentIdx === focusables.length - 1 || currentIdx === -1) {
        event.preventDefault();
        focusables[0].focus({preventScroll: true});
      }
    }
  }

  return {focusInitialTarget, onPopoverPositioned, handleComposerKeydown, handlePanelKeydown};
}
