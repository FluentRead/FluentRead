/**
 * @file src/features/writing-assistant/ui/composables/useWritingMenuNav.ts
 * 文件职责：管理写作助手面板内语言选择器、更多菜单与插入方式菜单的互斥开关、失焦收起及键盘方向键/Escape 导航。
 * 主要内容：导出 useWritingMenuNav，统一维护菜单布尔状态、焦点恢复、ShadowRoot 兼容的 activeElement 查询以及菜单项循环聚焦。
 * 模块边界：不发起写作请求也不读取持久化配置，仅接收对应容器与触发按钮的 Vue ref 并暴露纯 UI 交互方法。
 */
import {nextTick, ref, type Ref} from 'vue';

export interface WritingMenuNavRefs {
  langWrap: Ref<HTMLElement | undefined>;
  langTrigger: Ref<HTMLButtonElement | undefined>;
  moreWrap: Ref<HTMLElement | undefined>;
  moreTrigger: Ref<HTMLButtonElement | undefined>;
  insertWrap: Ref<HTMLElement | undefined>;
  insertToggleBtn: Ref<HTMLButtonElement | undefined>;
}

export function useWritingMenuNav(refs: WritingMenuNavRefs) {
  const languagePickerOpen = ref(false);
  const headerMenuOpen = ref(false);
  const insertOptionsOpen = ref(false);

  function closeAllMenus() {
    languagePickerOpen.value = false;
    headerMenuOpen.value = false;
    insertOptionsOpen.value = false;
  }

  function toggleLanguagePicker() {
    headerMenuOpen.value = false;
    insertOptionsOpen.value = false;
    languagePickerOpen.value = !languagePickerOpen.value;
  }

  function closeLanguagePicker(restoreFocus = false) {
    languagePickerOpen.value = false;
    if (restoreFocus) refs.langTrigger.value?.focus({preventScroll: true});
  }

  function closeLangOnBlur(event: FocusEvent) {
    if (!refs.langWrap.value?.contains(event.relatedTarget as Node | null)) languagePickerOpen.value = false;
  }

  async function toggleHeaderMenu() {
    languagePickerOpen.value = false;
    insertOptionsOpen.value = false;
    headerMenuOpen.value = !headerMenuOpen.value;
    if (!headerMenuOpen.value) return;
    await nextTick();
    refs.moreWrap.value?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({preventScroll: true});
  }

  function openHeaderMenu() {
    languagePickerOpen.value = false;
    insertOptionsOpen.value = false;
    headerMenuOpen.value = true;
    void nextTick(() => refs.moreWrap.value?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({preventScroll: true}));
  }

  function closeMoreOnBlur(event: FocusEvent) {
    if (!refs.moreWrap.value?.contains(event.relatedTarget as Node | null)) headerMenuOpen.value = false;
  }

  async function toggleInsertOptions(open?: boolean | Event) {
    languagePickerOpen.value = false;
    headerMenuOpen.value = false;
    insertOptionsOpen.value = open === true ? true : !insertOptionsOpen.value;
    if (!insertOptionsOpen.value) return;
    await nextTick();
    refs.insertWrap.value?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({preventScroll: true});
  }

  function closeInsertOnBlur(event: FocusEvent) {
    if (!refs.insertWrap.value?.contains(event.relatedTarget as Node | null)) insertOptionsOpen.value = false;
  }

  function navigateMenu(container: HTMLElement | undefined, event: KeyboardEvent, closeFn: () => void) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeFn();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    event.stopPropagation();
    if (!container) return;
    const items = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
    if (!items.length) return;
    const active = (container.getRootNode() as Document | ShadowRoot).activeElement;
    const index = items.indexOf(active as HTMLButtonElement);
    items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus({preventScroll: true});
  }

  function handleHeaderMenuKeydown(event: KeyboardEvent) {
    navigateMenu(refs.moreWrap.value, event, () => {
      headerMenuOpen.value = false;
      refs.moreTrigger.value?.focus({preventScroll: true});
    });
  }

  function handleInsertKeydown(event: KeyboardEvent) {
    navigateMenu(refs.insertWrap.value, event, () => {
      insertOptionsOpen.value = false;
      refs.insertToggleBtn.value?.focus({preventScroll: true});
    });
  }

  return {
    languagePickerOpen,
    headerMenuOpen,
    insertOptionsOpen,
    closeAllMenus,
    toggleLanguagePicker,
    closeLanguagePicker,
    closeLangOnBlur,
    toggleHeaderMenu,
    openHeaderMenu,
    closeMoreOnBlur,
    toggleInsertOptions,
    closeInsertOnBlur,
    handleHeaderMenuKeydown,
    handleInsertKeydown,
  };
}
