<script setup lang="ts">
import { withBase } from 'vitepress'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <!-- 1. pin-toolbar: Puzzle click -> Extensions popover drops -> Pin click -> FluentRead pops into toolbar -->
  <div class="ld-frame ld-pin">
    <div class="ld-chrome-bar ld-pin-bar">
      <span class="ld-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="ld-url">news.ycombinator.com</span>
      <span class="ld-pill-badge ld-pill-success ld-pin-done-badge">✓ {{ t('已固定', 'Pinned') }}</span>
      <div class="ld-pin-tools">
        <span class="ld-pin-toolbar-icon" aria-hidden="true">
          <img :src="withBase('/brand-icon.webp')" width="18" height="18" alt="" />
        </span>
        <span class="ld-pin-puzzle" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M9 4v3H5v5H3a2 2 0 0 0 0 4h2v5h5v-2a2 2 0 0 1 4 0v2h5v-5h-2a2 2 0 0 1 0-4h2V7h-5V4a2.5 2.5 0 0 0-5 0Z" />
          </svg>
          <span class="ld-ripple ld-pin-ripple-puzzle"></span>
        </span>
      </div>
    </div>

    <div class="ld-pin-stage">
      <div class="ld-pin-skeleton" aria-hidden="true">
        <i style="width: 38%"></i>
        <i style="width: 84%"></i>
        <i style="width: 72%"></i>
        <i style="width: 56%"></i>
      </div>

      <div class="ld-ext-popover">
        <div class="ld-ext-head">{{ t('扩展程序', 'Extensions') }}</div>
        <div class="ld-ext-row">
          <img :src="withBase('/brand-icon.webp')" width="20" height="20" alt="" />
          <div class="ld-ext-meta">
            <strong>{{ t('流畅阅读', 'FluentRead') }}</strong>
            <small>{{ t('全能双语翻译', 'Bilingual reader') }}</small>
          </div>
          <span class="ld-ext-pin-btn" aria-hidden="true">
            <svg viewBox="0 0 24 24">
              <path d="m8 3 8 0-1 7 3 4v2H6v-2l3-4ZM12 16v6" />
            </svg>
            <span class="ld-ripple ld-pin-ripple-btn"></span>
          </span>
        </div>
      </div>
    </div>

    <span class="ld-ptr ld-ptr-arrow ld-pin-ptr" aria-hidden="true">
      <svg viewBox="0 0 20 22">
        <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
      </svg>
    </span>
  </div>

  <!-- 2. popup-live: 1:1 faithful v0.0.44 Popup clicking pink 翻译（⌥+T）-> flips to 还原（⌥+T）& translates page -->
</template>

<style scoped>
/* ==========================================================================
   1. pin-toolbar (7.2s cycle)
   ========================================================================== */
.ld-pin-tools {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.ld-pin-done-badge {
  animation: ld-pin-badge 7.2s ease-in-out infinite;
}

.ld-pin-toolbar-icon {
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  background: var(--fr-docs-brand-soft, #fff0f5);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  overflow: hidden;
  animation: ld-pin-toolbar-pop 7.2s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-pin-puzzle {
  position: relative;
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  color: var(--fr-docs-muted, #5d6678);
  animation: ld-pin-puzzle-active 7.2s ease-in-out infinite;
}

.ld-pin-puzzle svg,
.ld-ext-pin-btn svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.ld-pin-ripple-puzzle {
  left: 50%;
  top: 50%;
  animation: ld-pin-ripple-1 7.2s ease-out infinite;
}

.ld-pin-stage {
  position: relative;
  height: 176px;
  padding: 20px 22px;
  background: var(--fr-docs-surface, #ffffff);
}

.ld-pin-skeleton {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 58%;
}

.ld-pin-skeleton i {
  display: block;
  height: 9px;
  border-radius: 99px;
  background: var(--fr-docs-surface-soft, #f7f8fb);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
}

.ld-ext-popover {
  position: absolute;
  top: 8px;
  right: 14px;
  width: 236px;
  padding: 10px 12px 12px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface, #ffffff);
  box-shadow: var(--fr-docs-shadow-md, 0 8px 24px rgba(22, 27, 38, 0.1));
  transform-origin: top right;
  animation: ld-pin-popover 7.2s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-ext-head {
  font-size: 11px;
  font-weight: 600;
  color: var(--fr-docs-muted, #5d6678);
  padding-bottom: 8px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
}

.ld-ext-row {
  display: flex;
  align-items: center;
  gap: 9px;
}

.ld-ext-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  line-height: 1.3;
}

.ld-ext-meta strong {
  font-size: 12.5px;
  color: var(--fr-docs-ink, #172033);
}

.ld-ext-meta small {
  font-size: 10.5px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-ext-pin-btn {
  position: relative;
  display: inline-grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  color: var(--fr-docs-muted, #5d6678);
  animation: ld-pin-btn-fill 7.2s ease-in-out infinite;
}

.ld-ext-pin-btn svg {
  animation: ld-pin-icon-fill 7.2s ease-in-out infinite;
}

.ld-pin-ripple-btn {
  left: 50%;
  top: 50%;
  animation: ld-pin-ripple-2 7.2s ease-out infinite;
}

/* Pointer anchored to right edge of .ld-pin frame so it hits Puzzle (top:21px, right:24px) & Pin button (top:105px, right:38px) cleanly */
.ld-pin-ptr {
  top: 0;
  right: 0;
  animation: ld-pin-ptr-move 7.2s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

@keyframes ld-pin-ptr-move {
  0%, 8% {
    opacity: 0;
    transform: translate(-120px, 118px) scale(1);
  }
  12% {
    opacity: 1;
    transform: translate(-96px, 84px) scale(1);
  }
  19% {
    opacity: 1;
    transform: translate(-18px, 18px) scale(1);
  }
  22% {
    opacity: 1;
    transform: translate(-18px, 20px) scale(0.9);
  }
  26% {
    opacity: 1;
    transform: translate(-18px, 18px) scale(1);
  }
  38% {
    opacity: 1;
    transform: translate(-30px, 102px) scale(1);
  }
  45% {
    opacity: 1;
    transform: translate(-30px, 102px) scale(1);
  }
  48% {
    opacity: 1;
    transform: translate(-30px, 104px) scale(0.9);
  }
  53%, 68% {
    opacity: 1;
    transform: translate(-30px, 102px) scale(1);
  }
  78%, 100% {
    opacity: 0;
    transform: translate(-64px, 128px) scale(1);
  }
}

@keyframes ld-pin-ripple-1 {
  0%, 20% { opacity: 0; transform: scale(0.3); }
  23% { opacity: 0.95; transform: scale(0.8); }
  32%, 100% { opacity: 0; transform: scale(1.65); }
}

@keyframes ld-pin-ripple-2 {
  0%, 46% { opacity: 0; transform: scale(0.3); }
  49% { opacity: 0.95; transform: scale(0.8); }
  58%, 100% { opacity: 0; transform: scale(1.65); }
}

@keyframes ld-pin-puzzle-active {
  0%, 20%, 72%, 100% {
    border-color: var(--fr-docs-line, #e7eaf1);
    color: var(--fr-docs-muted, #5d6678);
    background: var(--fr-docs-surface, #ffffff);
  }
  23%, 68% {
    border-color: var(--fr-docs-brand-border, #f3cdd9);
    color: var(--vp-c-brand-1, #d4235a);
    background: var(--fr-docs-brand-soft, #fff0f5);
  }
}

@keyframes ld-pin-popover {
  0%, 22% {
    opacity: 0;
    transform: translateY(-8px) scale(0.95);
  }
  29%, 67% {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
  74%, 100% {
    opacity: 0;
    transform: translateY(-6px) scale(0.96);
  }
}

@keyframes ld-pin-btn-fill {
  0%, 47% {
    border-color: var(--fr-docs-line, #e7eaf1);
    background: transparent;
    color: var(--fr-docs-muted, #5d6678);
  }
  51%, 88% {
    border-color: var(--fr-docs-brand-border, #f3cdd9);
    background: var(--fr-docs-brand-soft, #fff0f5);
    color: var(--vp-c-brand-1, #d4235a);
  }
  94%, 100% {
    border-color: var(--fr-docs-line, #e7eaf1);
    background: transparent;
    color: var(--fr-docs-muted, #5d6678);
  }
}

@keyframes ld-pin-icon-fill {
  0%, 47% { fill: none; }
  51%, 88% { fill: var(--fr-docs-brand, #ef4776); }
  94%, 100% { fill: none; }
}

@keyframes ld-pin-toolbar-pop {
  0%, 49% {
    width: 0;
    opacity: 0;
    border-width: 0;
    transform: scale(0.35);
  }
  56% {
    width: 24px;
    opacity: 1;
    border-width: 1px;
    transform: scale(1.12);
  }
  61%, 88% {
    width: 24px;
    opacity: 1;
    border-width: 1px;
    transform: scale(1);
  }
  95%, 100% {
    width: 0;
    opacity: 0;
    border-width: 0;
    transform: scale(0.35);
  }
}

@keyframes ld-pin-badge {
  0%, 52% { opacity: 0; transform: translateY(3px); }
  59%, 88% { opacity: 1; transform: translateY(0); }
  95%, 100% { opacity: 0; transform: translateY(3px); }
}

@container (max-width: 560px) {
  .ld-ext-popover {
    width: 212px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ld-pin-done-badge,
  .ld-pin-toolbar-icon,
  .ld-pin-puzzle,
  .ld-ext-popover,
  .ld-ext-pin-btn,
  .ld-ext-pin-btn svg {
    animation: none !important;
  }

  .ld-pin-toolbar-icon { width: 24px; opacity: 1; transform: none; }
  .ld-pin-done-badge { opacity: 1; }
  .ld-ext-popover { opacity: 1; transform: none; }
  .ld-ext-pin-btn { border-color: var(--fr-docs-brand-border, #f3cdd9); background: var(--fr-docs-brand-soft, #fff0f5); color: var(--vp-c-brand-1, #d4235a); }
  .ld-ext-pin-btn svg { fill: var(--fr-docs-brand, #ef4776); }
}
</style>
