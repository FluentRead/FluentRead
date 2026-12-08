<script setup lang="ts">
import { withBase } from 'vitepress'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="ld-frame ld-area">
    <div class="ld-chrome-bar ld-area-bar">
      <span class="ld-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="ld-url">{{ t('architecture-diagram.png', 'system-overview-jp.png') }}</span>
      <span class="ld-keycap-group ld-area-hotkey" aria-hidden="true">
        <kbd class="ld-keycap ld-area-k1">Shift</kbd>
        <span class="ld-keycap-plus">+</span>
        <kbd class="ld-keycap ld-area-k2">Z</kbd>
      </span>
    </div>

    <div class="ld-area-canvas">
      <div class="ld-area-chart">
        <small>{{ t('SYSTEM OVERVIEW', 'システム概要') }}</small>
        <strong>{{ t('Zero-latency local pipeline', 'ゼロ遅延ローカル処理') }}</strong>
        <p>{{ t('All files stay in your browser memory.', 'すべてのデータはブラウザ内で完結します。') }}</p>
      </div>

      <div class="ld-area-dim" aria-hidden="true"></div>

      <div class="ld-area-marquee" aria-hidden="true">
        <span class="ld-area-marquee-tag">Shift+Z</span>
      </div>

      <span class="ld-ptr ld-ptr-crosshair ld-area-cross" aria-hidden="true">
        <svg viewBox="0 0 24 24">
          <path d="M12 2v7M12 15v7M2 12h7M15 12h7" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round" />
          <path d="M12 2v7M12 15v7M2 12h7M15 12h7" fill="none" stroke="#172033" stroke-width="1.8" stroke-linecap="round" />
        </svg>
      </span>

      <div class="ld-area-card">
        <div class="ld-area-card-head">
          <img :src="withBase('/brand-icon.webp')" width="14" height="14" alt="" />
          <small>{{ t('圈选译文', 'Area result') }}</small>
        </div>
        <strong>{{ t('零延迟本地处理管线', 'Zero-latency local pipeline') }}</strong>
        <p>{{ t('所有文件均保留在浏览器本地内存中。', 'All data stays inside your browser.') }}</p>
      </div>
    </div>
  </div>

  <!-- 9. video-live: Dark video stage + timeline + audio wave + bilingual subs + Alt+M toggles 双语 <-> 仅原文 -->
</template>

<style scoped>
/* ==========================================================================
   8. area-live (8.0s cycle) — Shift+Z press -> dim -> crosshair drags marquee -> result card opens
   ========================================================================== */
.ld-area-k1,
.ld-area-k2 {
  animation: ld-area-key-press 8s ease-in-out infinite;
}

.ld-area-canvas {
  position: relative;
  min-height: 184px;
  padding: 20px;
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
  gap: 16px;
  align-items: center;
  background: var(--fr-docs-surface, #ffffff);
}

.ld-area-chart {
  position: relative;
  padding: 16px 18px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  display: flex;
  flex-direction: column;
  gap: 5px;
  z-index: 1;
}

.ld-area-chart small {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-area-chart strong {
  font-size: 14.5px;
  color: var(--fr-docs-ink, #172033);
}

.ld-area-chart p {
  font-size: 12px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-area-dim {
  position: absolute;
  inset: 0;
  background: rgba(15, 23, 42, 0.14);
  pointer-events: none;
  z-index: 4;
  animation: ld-area-dim-fade 8s ease-in-out infinite;
}

:global(.dark) .ld-area-dim {
  background: rgba(0, 0, 0, 0.34);
}

.ld-area-marquee {
  position: absolute;
  top: 26px;
  left: 16px;
  border: 2px dashed var(--fr-docs-brand, #ef4776);
  background: rgba(239, 71, 118, 0.08);
  border-radius: 8px;
  pointer-events: none;
  z-index: 8;
  animation: ld-area-marquee-drag 8s cubic-bezier(0.35, 0, 0.25, 1) infinite;
}

.ld-area-marquee-tag {
  position: absolute;
  top: -19px;
  left: 0;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--fr-docs-brand-action, #eb3a70);
  color: #ffffff;
  font-size: 9.5px;
  font-weight: 700;
  white-space: nowrap;
}

.ld-area-cross {
  top: 26px;
  left: 16px;
  animation: ld-area-cross-drag 8s cubic-bezier(0.35, 0, 0.25, 1) infinite;
}

.ld-area-card {
  position: relative;
  z-index: 10;
  padding: 14px 16px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  background: var(--fr-docs-surface, #ffffff);
  box-shadow: var(--fr-docs-shadow-md, 0 8px 24px rgba(22, 27, 38, 0.1));
  display: flex;
  flex-direction: column;
  gap: 5px;
  animation: ld-area-card-open 8s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-area-card-head {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.ld-area-card-head small {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--vp-c-brand-1, #d4235a);
}

.ld-area-card strong {
  font-size: 14px;
  color: var(--fr-docs-ink, #172033);
}

.ld-area-card p {
  font-size: 12px;
  color: var(--fr-docs-muted, #5d6678);
}

@keyframes ld-area-key-press {
  0%, 10% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
  14%, 20% {
    transform: translateY(2px);
    border-bottom-width: 1px;
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand, #ef4776);
    color: var(--vp-c-brand-1, #d4235a);
  }
  25%, 100% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
}

@keyframes ld-area-dim-fade {
  0%, 16% { opacity: 0; }
  22%, 52% { opacity: 1; }
  58%, 100% { opacity: 0; }
}

@keyframes ld-area-marquee-drag {
  0%, 20% { opacity: 0; width: 0; height: 0; }
  22% { opacity: 1; width: 0; height: 0; }
  50%, 86% { opacity: 1; width: calc(52% - 16px); height: 128px; }
  94%, 100% { opacity: 0; width: calc(52% - 16px); height: 128px; }
}

@keyframes ld-area-cross-drag {
  0%, 18% { opacity: 0; left: 16px; top: 26px; }
  22% { opacity: 1; left: 16px; top: 26px; }
  50% { opacity: 1; left: 52%; top: 154px; }
  56%, 100% { opacity: 0; left: 52%; top: 154px; }
}

@keyframes ld-area-card-open {
  0%, 50% { opacity: 0; transform: translateX(-8px) scale(0.96); }
  57%, 88% { opacity: 1; transform: translateX(0) scale(1); }
  95%, 100% { opacity: 0; transform: translateX(-6px) scale(0.97); }
}

@container (max-width: 560px) {
  .ld-area-canvas {
    grid-template-columns: 1fr;
  }

  .ld-area-marquee {
    animation-name: ld-area-marquee-drag-sm;
  }
}

@keyframes ld-area-marquee-drag-sm {
  0%, 20% { opacity: 0; width: 0; height: 0; }
  22% { opacity: 1; width: 0; height: 0; }
  50%, 86% { opacity: 1; width: calc(100% - 32px); height: 104px; }
  94%, 100% { opacity: 0; width: calc(100% - 32px); height: 104px; }
}

@media (prefers-reduced-motion: reduce) {
  .ld-area-k1,
  .ld-area-k2,
  .ld-area-dim,
  .ld-area-marquee,
  .ld-area-card {
    animation: none !important;
  }

  .ld-area-dim { opacity: 0; }
  .ld-area-marquee { opacity: 1; width: calc(52% - 16px); height: 128px; }
  .ld-area-card { opacity: 1; transform: none; }
}
</style>
