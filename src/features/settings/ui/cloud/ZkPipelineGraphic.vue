<!--
@file src/features/settings/ui/cloud/ZkPipelineGraphic.vue
文件职责：以通栏三步横向编辑化流程图直观呈现零知识端到端加密链路，让用户在登录前一眼看懂本地加盐加密、仅传密文与云端不可读且遗忘密钥无法找回的边界。
主要内容：采用全宽均分三列与轻盈连接指示器消除套娃方框与左右大片留白；每步由 32px 柔和圆形几何图标徽章、13px 标题与 11px 精简副标组成；挂载、悬停或键盘聚焦时播放克制的单轮序贯微动效并保持静息态连接符清晰可见，严格遵循减少动态效果偏好与语义配色变量。
模块边界：纯展示型微动效流程图组件，仅接收本地化标签、副标与动画开关属性，不访问存储、不触发网络请求，也不持有同步业务状态。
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
    <div class="zk-step s1" data-testid="zk-pipeline-step-local">
      <span class="zk-badge is-local" aria-hidden="true">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" focusable="false">
          <circle cx="6.8" cy="10.2" r="3.2" />
          <path d="M10 10.2h6.6M14.1 10.2v2.4M16.5 10.2v1.8" />
          <circle cx="13.8" cy="5.4" r="0.95" class="zk-salt-dot" />
          <circle cx="16.5" cy="6.8" r="0.75" class="zk-salt-dot" />
        </svg>
      </span>
      <span class="zk-copy">
        <span class="zk-title">{{ localLabel }}</span>
        <span v-if="localSub" class="zk-sub">{{ localSub }}</span>
      </span>
    </div>

    <span class="zk-conn a1" aria-hidden="true" data-testid="zk-pipeline-arrow-1">
      <svg viewBox="0 0 32 14" fill="none" focusable="false">
        <circle cx="4" cy="7" r="1.25" class="zk-dot d1" />
        <circle cx="11" cy="7" r="1.25" class="zk-dot d2" />
        <circle cx="18" cy="7" r="1.25" class="zk-dot d3" />
        <path d="M23 3.5L26.5 7L23 10.5" class="zk-chevron" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </span>

    <div class="zk-step s2" data-testid="zk-pipeline-step-cipher">
      <span class="zk-badge is-cipher" aria-hidden="true">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" focusable="false">
          <path d="M10 2.5L4.2 5v4.3c0 3.7 2.5 6.8 5.8 8.2 3.3-1.4 5.8-4.5 5.8-8.2V5L10 2.5z" />
          <rect x="7.6" y="9.5" width="4.8" height="3.6" rx="0.9" />
          <path d="M8.7 9.5V8.3a1.3 1.3 0 0 1 2.6 0v1.2" />
        </svg>
      </span>
      <span class="zk-copy">
        <span class="zk-title">{{ cipherLabel }}</span>
        <span v-if="cipherSub" class="zk-sub">{{ cipherSub }}</span>
      </span>
    </div>

    <span class="zk-conn a2" aria-hidden="true" data-testid="zk-pipeline-arrow-2">
      <svg viewBox="0 0 32 14" fill="none" focusable="false">
        <circle cx="4" cy="7" r="1.25" class="zk-dot d1" />
        <circle cx="11" cy="7" r="1.25" class="zk-dot d2" />
        <circle cx="18" cy="7" r="1.25" class="zk-dot d3" />
        <path d="M23 3.5L26.5 7L23 10.5" class="zk-chevron" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </span>

    <div class="zk-step s3" data-testid="zk-pipeline-node-server">
      <span class="zk-badge is-server" aria-hidden="true">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" focusable="false">
          <path d="M8.4 5.8A6.5 6.5 0 0 1 10 5.6c3.5 0 6.2 2.4 7.3 4.4-.4.8-1.1 1.7-2 2.4" />
          <path d="M11.6 14.2a6.5 6.5 0 0 1-1.6.2c-3.5 0-6.2-2.4-7.3-4.4.6-1.1 1.7-2.4 3.2-3.2" />
          <path d="M8.6 8.6a2 2 0 0 0 2.8 2.8" />
          <path d="M3.5 3.5l13 13" />
        </svg>
      </span>
      <span class="zk-copy">
        <span class="zk-title">{{ serverLabel }}</span>
        <span v-if="serverSub" class="zk-sub">{{ serverSub }}</span>
      </span>
    </div>
  </figure>
</template>
<script setup lang="ts">
import {computed, onBeforeUnmount, onMounted, ref} from 'vue';

const props = withDefaults(defineProps<{
  label: string;
  localLabel: string;
  localSub?: string;
  cipherLabel: string;
  cipherSub?: string;
  serverLabel: string;
  serverSub?: string;
  animated?: boolean;
}>(), {
  localSub: '',
  cipherSub: '',
  serverSub: '',
  animated: true,
});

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
    }, 1250);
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
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  gap: 12px;
  margin: 0;
  padding: 14px 18px;
  border: 1px solid var(--line, var(--fr-color-line));
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--surface-soft, var(--fr-color-surface-soft));
  outline: none;
}
.zk-pipe:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.zk-step {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-width: 0;
  opacity: 1;
}

.zk-badge {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: var(--fr-radius-full, 9999px);
  flex-shrink: 0;
}
.zk-badge svg {
  width: 18px;
  height: 18px;
}
.zk-badge.is-local {
  background: var(--surface, var(--fr-color-surface));
  border: 1px solid var(--line, var(--fr-color-line));
  color: var(--ink, var(--fr-color-ink));
  box-shadow: var(--fr-shadow-xs);
}
.zk-salt-dot {
  fill: var(--brand, var(--fr-color-brand));
  stroke: none;
}
.zk-badge.is-cipher {
  background: var(--brand-soft, var(--fr-color-brand-soft));
  border: 1px solid var(--fr-color-brand-border, var(--line));
  color: var(--brand-strong, var(--fr-color-brand-strong));
}
.zk-badge.is-server {
  background: var(--surface, var(--fr-color-surface));
  border: 1px solid var(--line, var(--fr-color-line));
  color: var(--muted, var(--fr-color-muted));
  box-shadow: var(--fr-shadow-xs);
}

.zk-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.zk-title {
  font-size: var(--fr-text-base, 13px);
  font-weight: 500;
  line-height: 1.35;
  color: var(--ink, var(--fr-color-ink));
  overflow-wrap: anywhere;
}
.zk-sub {
  font-size: var(--fr-text-xs, 11px);
  font-weight: 400;
  line-height: 1.35;
  color: var(--muted, var(--fr-color-muted));
  overflow-wrap: anywhere;
}

.zk-conn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--muted, var(--fr-color-muted));
  opacity: 0.72;
  flex-shrink: 0;
}
.zk-conn svg {
  display: block;
  width: 30px;
  height: 14px;
}
.zk-dot {
  fill: currentColor;
}

.is-playing .s1 { animation: zk-step-pulse 340ms var(--fr-ease-out) 0ms both; }
.is-playing .a1 { animation: zk-conn-wave 380ms var(--fr-ease-out) 140ms both; }
.is-playing .s2 { animation: zk-step-pulse 340ms var(--fr-ease-out) 300ms both; }
.is-playing .a2 { animation: zk-conn-wave 380ms var(--fr-ease-out) 460ms both; }
.is-playing .s3 { animation: zk-step-pulse 340ms var(--fr-ease-out) 620ms both; }

@keyframes zk-step-pulse {
  0% { opacity: 0.76; transform: translateY(1.5px); }
  100% { opacity: 1; transform: translateY(0); }
}
@keyframes zk-conn-wave {
  0% { opacity: 0.68; color: var(--muted, var(--fr-color-muted)); }
  50% { opacity: 1; color: var(--brand-strong, var(--fr-color-brand-strong)); }
  100% { opacity: 0.72; color: var(--muted, var(--fr-color-muted)); }
}

.is-static .zk-step,
.is-static .zk-conn {
  animation: none;
}

@media (max-width: 680px) {
  .zk-pipe {
    gap: 8px;
    padding: 12px;
  }
  .zk-step {
    flex-direction: column;
    text-align: center;
    gap: 6px;
  }
  .zk-conn svg {
    width: 24px;
  }
}

@media (max-width: 440px) {
  .zk-pipe {
    grid-template-columns: 1fr;
    gap: 8px;
    padding: 12px 14px;
  }
  .zk-step {
    flex-direction: row;
    justify-content: flex-start;
    text-align: start;
    gap: 10px;
  }
  .zk-conn {
    justify-content: flex-start;
    padding-inline-start: 10px;
  }
  .zk-conn svg {
    width: 18px;
    height: 12px;
    transform: rotate(90deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .is-playing .s1,
  .is-playing .s2,
  .is-playing .s3,
  .is-playing .a1,
  .is-playing .a2 {
    animation: none;
  }
}
</style>
