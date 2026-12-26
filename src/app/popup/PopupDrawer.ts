/**
 * @file src/app/popup/PopupDrawer.ts
 * 文件职责：提供 Popup 快捷抽屉的轻量原生模态实现，移除 Element Plus ElDrawer 及其样式依赖。
 * 主要内容：使用 Vue Teleport 渲染 .popup-drawer-modal 遮罩、.popup-drawer 对话框（role="dialog" / aria-modal）与 .el-drawer__body 滚动容器；支持背景点击关闭、可选 Escape 关闭与触屏视口定位变量兼容。
 * 模块边界：只导出受控抽屉组件；抽屉状态、内容、视口观测与全局 Escape 优先级仍由 PopupApp 管理。
 */
import {
  Teleport,
  defineComponent,
  h,
  onBeforeUnmount,
  watch,
  type PropType,
} from 'vue';
import './popup-drawer.css';

export default defineComponent({
  name: 'PopupDrawer',
  inheritAttrs: false,
  props: {
    modelValue: {type: Boolean, default: false},
    title: {type: String, default: ''},
    direction: {type: String, default: 'btt'},
    size: {type: [String, Number] as PropType<string | number>, default: 'auto'},
    withHeader: {type: Boolean, default: false},
    appendToBody: {type: Boolean, default: true},
    closeOnPressEscape: {type: Boolean, default: false},
    closeOnClickModal: {type: Boolean, default: true},
    modalClass: {type: String, default: ''},
  },
  emits: ['update:modelValue'],
  setup(props, {attrs, slots, emit}) {
    const close = () => emit('update:modelValue', false);
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    const syncKeydownListener = (open: boolean) => {
      window.removeEventListener('keydown', onKeydown);
      if (open && props.closeOnPressEscape) window.addEventListener('keydown', onKeydown);
    };
    watch(() => [props.modelValue, props.closeOnPressEscape] as const, ([open]) => {
      syncKeydownListener(open);
    }, {immediate: true, flush: 'sync'});
    onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));

    return () => {
      if (!props.modelValue) return null;
      const onOverlayClick = (event: MouseEvent) => {
        if (props.closeOnClickModal && event.target === event.currentTarget) close();
      };
      const dialog = h(
        'div',
        {
          ...attrs,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': props.title || undefined,
          'data-direction': props.direction,
          class: ['el-drawer', props.direction, attrs.class],
          style: [
            {
              width: '100%',
              display: 'flex',
              flexDirection: 'column',
              boxSizing: 'border-box',
              overflow: 'hidden',
              pointerEvents: 'auto',
              ...(props.size !== 'auto'
                ? {height: typeof props.size === 'number' ? `${props.size}px` : props.size}
                : {}),
            },
            attrs.style,
          ],
          onClick: (event: MouseEvent) => event.stopPropagation(),
        },
        [
          props.withHeader && props.title
            ? h('header', {class: 'el-drawer__header'}, [h('span', props.title)])
            : null,
          h('div', {class: 'el-drawer__body'}, slots.default?.()),
        ],
      );
      const overlay = h(
        'div',
        {
          class: ['el-overlay', props.modalClass],
          style: {
            position: 'fixed',
            inset: '0',
            zIndex: '2000',
            display: 'flex',
            alignItems: 'flex-end',
            justifyContent: 'center',
          },
          onClick: onOverlayClick,
        },
        [dialog],
      );
      return props.appendToBody ? h(Teleport, {to: 'body'}, overlay) : overlay;
    };
  },
});
