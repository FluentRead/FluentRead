<!--
 * @file src/ui/components/FrBorderBeam.vue
 * 文件职责：以纯 CSS GPU 合成层绘制 1.5px 细线旋转光束边框，为活跃卡片、拖放接收态或焦点提示提供克制而精致的 MagicUI 视觉反馈。
 * 主要内容：使用双层 linear-gradient(rgb(0 0 0) 0 0) 与 mask-composite exclude 抠出 1.5px 边框环带，内嵌旋转 conic-gradient 渐变层，支持 brand / success / info 三种语义色调、自定义时长与圆角继承；零裸色值且不拦截指针事件。
 * 模块边界：纯粹的装饰性视觉原语，不包含业务状态、网络请求或交互事件处理；在系统或应用内减少动效模式及 forced-colors 高对比模式下自动隐藏。
 -->
<template>
  <span
    v-if="active"
    class="fr-border-beam"
    :class="`is-${tone}`"
    :style="beamStyle"
    aria-hidden="true"
  />
</template>

<script setup lang="ts">
import { computed, type CSSProperties } from 'vue';

export type BorderBeamTone = 'brand' | 'success' | 'info';

const props = withDefaults(defineProps<{
  active?: boolean;
  tone?: BorderBeamTone;
  durationMs?: number;
  radius?: string;
}>(), {
  active: true,
  tone: 'brand',
  durationMs: 2800,
  radius: 'inherit',
});

const beamStyle = computed<CSSProperties>(() => ({
  '--fr-beam-duration': `${Math.max(600, props.durationMs)}ms`,
  borderRadius: props.radius,
}));
</script>

<style scoped>
.fr-border-beam {
  position: absolute;
  inset: 0;
  padding: 1.5px;
  pointer-events: none;
  border-radius: inherit;
  overflow: hidden;
  z-index: 2;
  --fr-beam-c1: var(--fr-beam-from, var(--fr-color-brand));
  --fr-beam-c2: var(--fr-beam-to, var(--fr-color-brand-strong));
  -webkit-mask:
    linear-gradient(rgb(0 0 0) 0 0) content-box,
    linear-gradient(rgb(0 0 0) 0 0);
  -webkit-mask-composite: xor;
  mask:
    linear-gradient(rgb(0 0 0) 0 0) content-box,
    linear-gradient(rgb(0 0 0) 0 0);
  mask-composite: exclude;
}

.fr-border-beam.is-success {
  --fr-beam-c1: var(--fr-success-indicator);
  --fr-beam-c2: var(--fr-success);
}

.fr-border-beam.is-info {
  --fr-beam-c1: var(--fr-info);
  --fr-beam-c2: var(--fr-color-brand);
}

.fr-border-beam::before {
  content: "";
  position: absolute;
  inset: -65%;
  background: conic-gradient(
    from 0deg,
    transparent 0deg 250deg,
    var(--fr-beam-c1) 305deg,
    var(--fr-beam-c2) 340deg,
    transparent 360deg
  );
  transform: rotate(0deg);
  animation: fr-border-beam-spin var(--fr-beam-duration, 2800ms) linear infinite;
  will-change: transform;
}

@keyframes fr-border-beam-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (forced-colors: active) {
  .fr-border-beam {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-border-beam,
  .fr-border-beam::before {
    animation: none;
    display: none;
  }
}

:root[data-reduced-motion="true"] .fr-border-beam,
:root[data-reduced-motion="true"] .fr-border-beam::before,
:host([data-reduced-motion="true"]) .fr-border-beam,
:host([data-reduced-motion="true"]) .fr-border-beam::before {
  animation: none;
  display: none;
}
</style>
