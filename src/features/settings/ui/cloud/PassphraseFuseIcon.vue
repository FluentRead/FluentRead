<!--
@file src/features/settings/ui/cloud/PassphraseFuseIcon.vue
文件职责：为密钥创建、解锁与轮换界面提供随输入进度实时响应的「密钥 + 盐值点阵 → 锁盾」微交互图形。
主要内容：根据 0 到 1 的字符长度进度逐步点亮 3×3 盐值点阵并平滑推进钥匙位移；达到有效长度并就绪时锁定盾牌并呈现成功语义色；输入错误密钥时触发 220 毫秒合成器水平轻抖与危险语义色提示；完整遵守减少动态效果偏好。
模块边界：纯展示微交互组件，不持有或校验真实口令原文，仅接收归一化进度与视觉状态。
-->
<template>
  <div
    class="fuse-icon"
    :class="[`is-${state}`, {'is-static': !animated}]"
    aria-hidden="true"
    data-testid="passphrase-fuse-icon"
    :data-state="state"
  >
    <svg viewBox="0 0 112 36" fill="none" stroke-linecap="round" stroke-linejoin="round" focusable="false">
      <rect x="1" y="1" width="110" height="34" rx="17" class="fp" />
      <g class="fk" :style="{transform: `translateX(${keyOffset}px)`}">
        <circle cx="20" cy="18" r="4.5" class="fs" />
        <path d="M24.5 18h10 M31 18v3 M34 18v2.5" class="fs" />
      </g>
      <circle
        v-for="(dot, index) in saltDots"
        :key="index"
        :cx="dot.x"
        :cy="dot.y"
        r="1.6"
        class="fd"
        :class="{'is-lit': index < litCount}"
      />
      <path d="M88 9l8 3v5.5c0 4.2-3.4 7.3-8 9.2-4.6-1.9-8-5-8-9.2V12z" class="fs" />
      <path v-if="state === 'locked'" d="M84.8 18.2l2.3 2.3 4.2-4.4" class="fc" />
      <path v-else d="M85.5 17.5h5v4h-5z M86.6 17.5v-1.7a1.4 1.4 0 0 1 2.8 0v1.7" class="fs" />
    </svg>
  </div>
</template>
<script setup lang="ts">
import {computed} from 'vue';

const props = withDefaults(defineProps<{
  progress: number;
  state?: 'idle' | 'typing' | 'locked' | 'error';
  animated?: boolean;
}>(), {state: 'idle', animated: true});

const clamped = computed(() => Math.max(0, Math.min(1, Number.isFinite(props.progress) ? props.progress : 0)));
const litCount = computed(() => (props.state === 'locked' ? 9 : Math.round(clamped.value * 9)));
const keyOffset = computed(() => (props.animated ? Math.round(clamped.value * 5) : 0));

const saltDots = [
  {x: 49, y: 12}, {x: 56, y: 12}, {x: 63, y: 12},
  {x: 49, y: 18}, {x: 56, y: 18}, {x: 63, y: 18},
  {x: 49, y: 24}, {x: 56, y: 24}, {x: 63, y: 24},
] as const;
</script>
<style scoped>
.fuse-icon { display: inline-flex; flex: none; }
.fuse-icon svg { display: block; width: 112px; height: 36px; stroke-width: 1.6; }
.fp { fill: var(--fr-color-surface-soft); stroke: var(--fr-color-line-strong); stroke-width: 1.25; }
.fs { stroke: var(--fr-color-muted); }
.fk { transition: transform var(--fr-duration-fast) var(--fr-ease-out); }
.fd { fill: var(--fr-color-muted); opacity: .22; transition: opacity var(--fr-duration-instant) var(--fr-ease-out), transform var(--fr-duration-instant) var(--fr-ease-out); transform-box: fill-box; transform-origin: center; }
.fd.is-lit { fill: var(--fr-color-brand); opacity: 1; transform: scale(1.12); }
.is-typing .fk .fs { stroke: var(--fr-color-brand); }
.is-locked .fp { fill: var(--fr-success-soft); stroke: var(--fr-success); }
.is-locked .fs, .fc { stroke: var(--fr-success); }
.is-locked .fd.is-lit { fill: var(--fr-success); }
.fc { stroke-width: 1.8; stroke-dasharray: 16; stroke-dashoffset: 0; animation: fdraw 180ms var(--fr-ease-out) both; }
.is-error { animation: fshake 220ms var(--fr-ease-out); }
.is-error .fp { fill: var(--fr-danger-soft); stroke: var(--fr-danger); }
.is-error .fs { stroke: var(--fr-danger); }
.is-error .fd { fill: var(--fr-danger); opacity: .65; }
@keyframes fshake { 0%, 100% { transform: translateX(0); } 25% { transform: translateX(-3px); } 55% { transform: translateX(3px); } 80% { transform: translateX(-1.5px); } }
@keyframes fdraw { from { stroke-dashoffset: 16; } to { stroke-dashoffset: 0; } }
.is-static, .is-static .fk, .is-static .fd, .is-static .fc { animation: none; transition: none; }
@media (prefers-reduced-motion: reduce) { .fuse-icon, .fk, .fd, .fc { animation: none; transition: none; } }
</style>
