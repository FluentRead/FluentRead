<!--
 * @file src/ui/components/FrNumberTicker.vue
 * 文件职责：以等宽数字（tabular-nums）呈现带弹簧缓出过渡的统计数值，在数值更新时避免宽度抖动并保持无障碍可读的最终语义值。
 * 主要内容：复用 src/ui/motion.ts 的 animateSpringNumber 单 rAF 循环驱动显示值平滑趋近目标 value，支持自定义 format 格式化函数、durationMs 时长与 ariaLabel 读屏标签；组件卸载或连续更新时立即取消上一帧动画，减少动效模式下瞬时落点。
 * 模块边界：无状态数据源的纯数值展示组件，不读取配置或统计存储，不包含外部动画库依赖。
 -->
<template>
  <span
    ref="rootEl"
    class="fr-number-ticker"
    :aria-label="accessibleLabel"
  >{{ formattedDisplay }}</span>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { animateSpringNumber } from '@/src/ui/motion';

const props = withDefaults(defineProps<{
  value: number;
  format?: (v: number) => string;
  durationMs?: number;
  ariaLabel?: string;
}>(), {
  format: (v: number) => Math.round(v).toLocaleString(),
  durationMs: 420,
});

const rootEl = ref<HTMLElement | null>(null);
const displayValue = ref(props.value);
let cancelActive: (() => void) | null = null;

const stopAnimation = () => {
  if (cancelActive) {
    cancelActive();
    cancelActive = null;
  }
};

watch(
  () => props.value,
  (nextValue) => {
    stopAnimation();
    cancelActive = animateSpringNumber({
      from: displayValue.value,
      to: nextValue,
      durationMs: props.durationMs,
      target: rootEl.value,
      onUpdate: (current) => {
        displayValue.value = current;
      },
      onDone: () => {
        cancelActive = null;
      },
    });
  },
);

onBeforeUnmount(stopAnimation);

const formattedDisplay = computed(() => props.format(displayValue.value));
const accessibleLabel = computed(() => props.ariaLabel ?? props.format(props.value));
</script>

<style scoped>
.fr-number-ticker {
  display: inline-block;
  font-variant-numeric: tabular-nums;
}
</style>
