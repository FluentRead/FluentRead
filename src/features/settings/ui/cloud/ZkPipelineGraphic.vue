<!--
@file src/features/settings/ui/cloud/ZkPipelineGraphic.vue
文件职责：以轻量纯 SVG 与 CSS 微动效直观呈现零知识端到端加密流程，让用户在登录前一眼理解本地先加密、云端仅存密文的原理。
主要内容：展示三段水平结构（本地数据 + 密钥与随机盐值 → 密文胶囊 → 无法读取内容的盲云端）；挂载后播放一次短促克制的单轮动效（总时长不超过 2.2 秒），支持悬停或键盘聚焦重播；遵循系统减少动态效果偏好与界面动画开关并在卸载时清理计时器。
模块边界：纯展示微动效组件，只接收文案标签与动画开关属性，不访问存储、不触发网络请求，也不持有同步业务状态。
-->
<template>
  <figure
    class="zk-pipe"
    :class="{'is-playing': playing, 'is-static': !motionEnabled}"
    role="img"
    tabindex="0"
    :aria-label="label"
    data-testid="zk-pipeline-graphic"
    @mouseenter="replay"
    @focus="replay"
  >
    <svg viewBox="0 0 360 64" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
      <g class="s1">
        <rect x="6" y="10" width="96" height="44" rx="9" class="n" />
        <path d="M21 23h10l3 3v14H21z M31 23v3h3 M24 31h7 M24 35h5" class="i" />
        <path d="M46 32h4 M48 30v4" class="m" />
        <path d="M62 28a4 4 0 1 1-4.8 3.9L54 35v3h2.5v-1.5H58v-1.5l1.2-1.2" class="b" />
        <path d="M77 26h.01M83 26h.01M89 26h.01M77 32h.01M83 32h.01M89 32h.01M77 38h.01M83 38h.01M89 38h.01" class="d" />
      </g>
      <path d="M108 32h26 M129 27l5 5-5 5" class="a a1" />
      <g class="s2">
        <rect x="140" y="14" width="80" height="36" rx="18" class="c" />
        <rect x="172" y="30" width="16" height="11" rx="2.5" class="b" />
        <path d="M175 30v-3.5a5 5 0 0 1 10 0V30" class="b" />
      </g>
      <path d="M226 32h26 M247 27l5 5-5 5" class="a a2" />
      <g class="s3">
        <rect x="258" y="10" width="96" height="44" rx="9" class="n" />
        <path d="M282 39h-2a5 5 0 0 1-.5-10 7 7 0 0 1 13.5-1.5 4.5 4.5 0 0 1 1.5 8.7" class="i" />
        <path d="M312 24l16 16 M314 32c2.2-3.2 5.2-4.8 8-4.8 2.8 0 5.8 1.6 8 4.8-2.2 3.2-5.2 4.8-8 4.8-2.8 0-5.8-1.6-8-4.8z" class="m" />
      </g>
    </svg>
    <figcaption class="zk-labels">
      <span class="zk-label-primary">{{ localLabel }} + {{ keySaltLabel }}</span>
      <span>{{ cipherLabel }}</span>
      <span>{{ serverLabel }}</span>
    </figcaption>
  </figure>
</template>
<script setup lang="ts">
import {computed, onBeforeUnmount, onMounted, ref} from 'vue';

const props = withDefaults(defineProps<{
  label: string;
  localLabel: string;
  keySaltLabel: string;
  cipherLabel: string;
  serverLabel: string;
  animated?: boolean;
}>(), {animated: true});

const playing = ref(false);
const prefersReduced = ref(false);
let replayTimer: ReturnType<typeof setTimeout> | null = null;

function readReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

const motionEnabled = computed(() => props.animated && !prefersReduced.value);

function clearTimer() {
  if (replayTimer !== null) {
    clearTimeout(replayTimer);
    replayTimer = null;
  }
}

function replay() {
  prefersReduced.value = readReducedMotion();
  if (!motionEnabled.value) {
    playing.value = false;
    clearTimer();
    return;
  }
  clearTimer();
  playing.value = false;
  replayTimer = setTimeout(() => {
    playing.value = true;
    replayTimer = setTimeout(() => {
      playing.value = false;
      replayTimer = null;
    }, 2200);
  }, 16);
}

onMounted(() => {
  prefersReduced.value = readReducedMotion();
  if (motionEnabled.value) replay();
});

onBeforeUnmount(clearTimer);
</script>
<style scoped>
.zk-pipe {
  margin: 0;
  padding: 14px 16px;
  border: 1px solid var(--line, var(--fr-color-line));
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--surface-soft, var(--fr-color-surface-soft));
  outline: none;
}
.zk-pipe:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}
.zk-pipe svg {
  display: block;
  width: 100%;
  max-width: 396px;
  height: auto;
  margin: 0 auto;
  stroke-width: 1.6;
}
.n { fill: var(--surface, var(--fr-color-surface)); stroke: var(--fr-color-line-strong, var(--line)); stroke-width: 1.25; }
.c { fill: var(--brand-soft, var(--fr-color-brand-soft)); stroke: var(--fr-color-brand-border, var(--brand-strong)); stroke-width: 1.5; }
.i { stroke: var(--ink, var(--fr-color-ink)); }
.m, .a { stroke: var(--muted, var(--fr-color-muted)); }
.b { stroke: var(--brand, var(--fr-color-brand)); stroke-width: 1.7; }
.d { stroke: var(--brand-strong, var(--fr-color-brand-strong)); stroke-width: 2.6; opacity: .7; }
.a { stroke-dasharray: 44; stroke-dashoffset: 0; }
.zk-labels {
  display: grid;
  grid-template-columns: minmax(0, 1.45fr) minmax(0, 0.95fr) minmax(0, 1fr);
  align-items: center;
  gap: var(--fr-space-2, 8px);
  max-width: 460px;
  margin: var(--fr-space-2, 8px) auto 0;
  color: var(--muted, var(--fr-color-muted));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  line-height: 1.4;
  text-align: center;
  text-wrap: balance;
}
.zk-label-primary {
  white-space: nowrap;
}
.is-playing .s1 { animation: zp 420ms var(--fr-ease-out) both; }
.is-playing .a1 { animation: zd 420ms var(--fr-ease-out) 260ms both; }
.is-playing .s2 { animation: zp 440ms var(--fr-ease-out) 620ms both; }
.is-playing .a2 { animation: zd 420ms var(--fr-ease-out) 1020ms both; }
.is-playing .s3 { animation: zp 420ms var(--fr-ease-out) 1380ms both; }
@keyframes zp { from { opacity: .28; transform: translateY(3px); } to { opacity: 1; transform: translateY(0); } }
@keyframes zd { from { opacity: .2; stroke-dashoffset: 44; } to { opacity: 1; stroke-dashoffset: 0; } }
.is-static .s1, .is-static .s2, .is-static .s3, .is-static .a { animation: none; }
@media (max-width: 440px) {
  .zk-labels { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .zk-label-primary { white-space: normal; }
}
@media (prefers-reduced-motion: reduce) { .is-playing .s1, .is-playing .s2, .is-playing .s3, .is-playing .a { animation: none; } }
</style>
