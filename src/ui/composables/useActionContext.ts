/**
 * @file src/ui/composables/useActionContext.ts
 * 文件职责：提供通用的 Vue 组件操作上下文守卫 composable，限定异步回调只属于当前活跃上下文。
 * 主要内容：导出 `useActionContext(enabled, identity)`，在启用状态、依赖身份变化、keep-alive 停用与组件卸载时同步递增 revision 并失效先前捕获的操作令牌。
 * 模块边界：位于 src/ui 通用组合层，仅依赖 Vue 生命周期钩子，不耦合任何 settings 或业务领域规则。
 */
import {computed, onActivated, onBeforeUnmount, onDeactivated, ref, watch} from 'vue';

export function useActionContext(enabled: () => boolean, identity: () => readonly unknown[]) {
    const viewActive = ref(true);
    const revision = ref(0);
    const active = computed(() => viewActive.value && enabled());
    watch(() => [active.value, ...identity()], () => {
        revision.value += 1;
    }, {flush: 'sync'});
    onActivated(() => {
        viewActive.value = true;
    });
    onDeactivated(() => {
        viewActive.value = false;
    });
    onBeforeUnmount(() => {
        viewActive.value = false;
    });

    function capture(): () => boolean {
        const captured = revision.value;
        return () => active.value && captured === revision.value;
    }

    // 外部控件可能缓存事件或延迟发出关闭通知；调用方可据此重建所属控件。
    return {active, capture, revision: computed(() => revision.value)};
}
