<!--
@file src/features/settings/ui/cloud/SyncStateBadge.vue
文件职责：为 FluentRead 云同步状态行提供 20×20 紧凑加密状态徽标，用极克制的纯矢量动效表达同步中、已完成、冲突与锁定状态。
主要内容：同步中显示双发丝弧线绕静止挂锁旋转；刚同步完成时播放 180 毫秒对勾描边动效并保持绿色状态点；冲突、配额已满与锁定态显示警告语义；错误态显示危险语义；严格遵守减少动态效果偏好与界面动画开关。
模块边界：纯状态展示徽标，不轮询后台、不发起同步请求，仅根据父组件传入的同步阶段切换图标与动效类。
-->
<template>
  <span
    class="sync-badge"
    :class="[`is-${state}`, {'is-fresh-check': freshCheck, 'is-static': !animated}]"
    aria-hidden="true"
    data-testid="sync-state-badge"
    :data-state="state"
  >
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke-linecap="round" stroke-linejoin="round" focusable="false">
      <g v-if="state === 'syncing'" class="so"><path d="M10 2a8 8 0 0 1 7.4 5 M10 18a8 8 0 0 1-7.4-5" class="sa" /></g>
      <template v-if="state === 'synced'">
        <path d="M10 2.5l6 2.2v4.3c0 3.4-2.6 5.9-6 7.5-3.4-1.6-6-4.1-6-7.5V4.7z" class="ss" />
        <path d="M7.5 9.8l1.8 1.8 3.4-3.6" class="sc" />
        <circle cx="16.2" cy="15.8" r="2.3" class="sd" />
      </template>
      <path v-else-if="state === 'syncing'" d="M6.8 9.5h6.4v5H6.8z M8 9.5V8a2 2 0 0 1 4 0v1.5" class="sl" />
      <path v-else-if="state === 'conflict' || state === 'quota-exceeded' || state === 'locked'" d="M10 2.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15z M10 6.5v4 M10 13.3h.01" class="sw" />
      <path v-else-if="state === 'error' || state === 'vault-reset'" d="M10 2.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15z M7.5 7.5l5 5 M12.5 7.5l-5 5" class="se" />
      <path v-else d="M10 2.5l6 2.2v4.3c0 3.4-2.6 5.9-6 7.5-3.4-1.6-6-4.1-6-7.5V4.7z M7.8 9.4h4.4V13H7.8z M8.7 9.4V8.3a1.3 1.3 0 0 1 2.6 0v1.1" class="ss" />
    </svg>
  </span>
</template>
<script setup lang="ts">
import {onBeforeUnmount, ref, watch} from 'vue';

export type SyncBadgeState = 'idle' | 'syncing' | 'synced' | 'conflict' | 'quota-exceeded' | 'vault-reset' | 'error' | 'locked';

const props = withDefaults(defineProps<{
  state: SyncBadgeState;
  animated?: boolean;
}>(), {animated: true});

const freshCheck = ref(false);
let checkTimer: ReturnType<typeof setTimeout> | null = null;

function clearCheckTimer() {
  if (checkTimer !== null) {
    clearTimeout(checkTimer);
    checkTimer = null;
  }
}

watch(() => props.state, (next, prev) => {
  clearCheckTimer();
  if (prev === 'syncing' && next === 'synced' && props.animated) {
    freshCheck.value = true;
    checkTimer = setTimeout(() => {
      freshCheck.value = false;
      checkTimer = null;
    }, 240);
  } else {
    freshCheck.value = false;
  }
});

onBeforeUnmount(clearCheckTimer);
</script>
<style scoped>
.sync-badge { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 20px; height: 20px; }
.sync-badge svg { stroke-width: 1.5; }
.ss { stroke: var(--fr-color-muted); }
.sl { stroke: var(--fr-color-brand-strong); }
.sa { stroke: var(--fr-color-brand); }
.so { transform-origin: 10px 10px; animation: sspin 960ms linear infinite; }
.is-synced .ss, .sc { stroke: var(--fr-success); }
.sc { stroke-width: 1.7; stroke-dasharray: 12; stroke-dashoffset: 0; }
.is-fresh-check .sc { animation: sdraw 180ms var(--fr-ease-out) both; }
.sd { fill: var(--fr-success-indicator); }
.sw { stroke: var(--fr-warning); }
.se { stroke: var(--fr-danger); }
@keyframes sspin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
@keyframes sdraw { from { stroke-dashoffset: 12; } to { stroke-dashoffset: 0; } }
.is-static .so, .is-static .sc { animation: none; }
@media (prefers-reduced-motion: reduce) { .so, .sc { animation: none; } }
</style>
