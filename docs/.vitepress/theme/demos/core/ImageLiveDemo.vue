<script setup lang="ts">
import { withBase } from 'vitepress'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="ld-frame ld-img">
    <div class="ld-img-stage">
      <div class="ld-poster">
        <div class="ld-poster-decor" aria-hidden="true">
          <span class="ld-poster-sun"></span>
          <span class="ld-poster-wave"></span>
        </div>

        <div class="ld-poster-top">
          <span class="ld-poster-kicker">
            <span class="ld-img-t-orig">{{ t('TOKYO DESIGN · 2026', '東京デザイン展 · 2026') }}</span>
            <span class="ld-img-t-new">{{ t('东京设计展 · 2026', 'TOKYO DESIGN · 2026') }}</span>
          </span>

          <span class="ld-img-action-badge">
            <img :src="withBase('/brand-icon.webp')" width="14" height="14" alt="" />
            <span>{{ t('翻译图片', 'Translate image') }}</span>
            <span class="ld-ripple ld-img-ripple"></span>
          </span>
        </div>

        <div class="ld-poster-bubble">
          <span class="ld-img-t-orig">{{ t("Let's explore the city after rain!", '雨上がりの街を一緒に歩こう！') }}</span>
          <span class="ld-img-t-new">{{ t('雨停了，一起去探索这座城市吧！', "Let's walk the city together after the rain!") }}</span>
        </div>

        <p class="ld-poster-sub">
          <span class="ld-img-t-orig">{{ t('Open daily 10:00 – 20:00 · Free entry', '毎日 10:00 – 20:00 開催 · 入場無料') }}</span>
          <span class="ld-img-t-new">{{ t('每日 10:00 – 20:00 开放 · 免费入场', 'Open daily 10:00 – 20:00 · Free entry') }}</span>
        </p>

        <div class="ld-ocr-beam" aria-hidden="true"></div>

        <span class="ld-pill-badge ld-pill-success ld-ocr-badge">
          {{ t('本机 OCR · 原图不上传', 'Local OCR · On-device') }}
        </span>

        <span class="ld-ptr ld-ptr-arrow ld-img-ptr" aria-hidden="true">
          <svg viewBox="0 0 20 22">
            <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
          </svg>
        </span>
      </div>
    </div>
  </div>

  <!-- 8. area-live: Shift+Z keycaps press -> viewport dims -> SVG crosshair drags dashed pink marquee -> floating translation card opens -->
</template>

<style scoped>
/* ==========================================================================
   7. image-live (7.8s cycle) — Hover poster -> badge pops & clicks -> local OCR scan -> in-place bubble morph
   ========================================================================== */
.ld-img-stage {
  padding: 16px 18px;
  background: var(--fr-docs-canvas, #f6f7fa);
}

.ld-poster {
  position: relative;
  border-radius: 11px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: linear-gradient(135deg, #fff5f8 0%, #f5f7ff 100%);
  padding: 18px 20px 22px;
  min-height: 172px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 14px;
}

:global(.dark) .ld-poster {
  background: linear-gradient(135deg, #271e26 0%, #1d2331 100%);
}

.ld-poster-decor {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
}

.ld-poster-sun {
  position: absolute;
  right: -28px;
  top: -28px;
  width: 120px;
  height: 120px;
  border-radius: 50%;
  background: rgba(239, 71, 118, 0.12);
}

.ld-poster-wave {
  position: absolute;
  left: -30px;
  bottom: -55px;
  width: 220px;
  height: 100px;
  border-radius: 50%;
  background: rgba(37, 99, 166, 0.08);
}

.ld-poster-top {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.ld-poster-kicker {
  display: grid;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-img-action-badge {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  box-shadow: 0 4px 12px rgba(22, 27, 38, 0.12);
  font-size: 11px;
  font-weight: 600;
  color: var(--vp-c-brand-1, #d4235a);
  animation: ld-img-badge-pop 7.8s ease-in-out infinite;
}

.ld-img-ripple {
  left: 50%;
  top: 50%;
  animation: ld-img-ripple-anim 7.8s ease-out infinite;
}

.ld-poster-bubble {
  position: relative;
  z-index: 2;
  align-self: flex-start;
  display: grid;
  padding: 11px 16px;
  border-radius: 16px 16px 16px 4px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1.5px solid var(--fr-docs-line-strong, #d2d7e2);
  box-shadow: 0 4px 14px rgba(22, 27, 38, 0.07);
  font-size: 15px;
  font-weight: 700;
  color: var(--fr-docs-ink, #172033);
  animation: ld-img-bubble-highlight 7.8s ease-in-out infinite;
}

.ld-poster-sub {
  position: relative;
  z-index: 2;
  display: grid;
  font-size: 12px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-img-t-orig,
.ld-img-t-new {
  grid-area: 1 / 1;
}

.ld-img-t-orig {
  animation: ld-img-orig-out 7.8s ease-in-out infinite;
}

.ld-img-t-new {
  color: var(--vp-c-brand-1, #d4235a);
  animation: ld-img-new-in 7.8s ease-in-out infinite;
}

.ld-ocr-beam {
  position: absolute;
  left: 0;
  right: 0;
  height: 28px;
  top: -32px;
  background: linear-gradient(180deg, transparent, rgba(239, 71, 118, 0.24), var(--fr-docs-brand, #ef4776));
  z-index: 6;
  pointer-events: none;
  animation: ld-ocr-sweep 7.8s ease-in-out infinite;
}

.ld-ocr-badge {
  position: absolute;
  right: 16px;
  bottom: 14px;
  z-index: 4;
  animation: ld-ocr-badge-show 7.8s ease-in-out infinite;
}

.ld-img-ptr {
  top: 0;
  right: 0;
  animation: ld-img-ptr-move 7.8s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

@keyframes ld-img-ptr-move {
  0%, 8% { opacity: 0; transform: translate(-180px, 115px) scale(1); }
  15% { opacity: 1; transform: translate(-140px, 84px) scale(1); }
  25% { opacity: 1; transform: translate(-52px, 24px) scale(1); }
  28% { opacity: 1; transform: translate(-52px, 26px) scale(0.9); }
  34%, 44% { opacity: 1; transform: translate(-52px, 24px) scale(1); }
  52%, 100% { opacity: 0; transform: translate(-90px, 76px) scale(1); }
}

@keyframes ld-img-badge-pop {
  0%, 12% { opacity: 0; transform: translateY(-4px) scale(0.9); }
  18%, 42% { opacity: 1; transform: translateY(0) scale(1); }
  48%, 100% { opacity: 0; transform: translateY(-4px) scale(0.92); }
}

@keyframes ld-img-ripple-anim {
  0%, 26% { opacity: 0; transform: scale(0.3); }
  29% { opacity: 0.95; transform: scale(0.85); }
  38%, 100% { opacity: 0; transform: scale(1.7); }
}

@keyframes ld-ocr-sweep {
  0%, 30% { opacity: 0; top: -32px; }
  34% { opacity: 1; top: -10px; }
  50% { opacity: 1; top: 105%; }
  54%, 100% { opacity: 0; top: 105%; }
}

@keyframes ld-img-orig-out {
  0%, 42% { opacity: 1; }
  48%, 88% { opacity: 0; }
  94%, 100% { opacity: 1; }
}

@keyframes ld-img-new-in {
  0%, 42% { opacity: 0; }
  48%, 88% { opacity: 1; }
  94%, 100% { opacity: 0; }
}

@keyframes ld-img-bubble-highlight {
  0%, 44% { border-color: var(--fr-docs-line-strong, #d2d7e2); }
  50%, 88% { border-color: var(--fr-docs-brand-border, #f3cdd9); }
  94%, 100% { border-color: var(--fr-docs-line-strong, #d2d7e2); }
}

@keyframes ld-ocr-badge-show {
  0%, 34% { opacity: 0; transform: translateY(4px); }
  42%, 88% { opacity: 1; transform: translateY(0); }
  94%, 100% { opacity: 0; transform: translateY(4px); }
}

@media (prefers-reduced-motion: reduce) {
  .ld-img-action-badge,
  .ld-poster-bubble,
  .ld-img-t-orig,
  .ld-img-t-new,
  .ld-ocr-beam,
  .ld-ocr-badge {
    animation: none !important;
  }

  .ld-img-action-badge, .ld-ocr-beam { opacity: 0; }
  .ld-img-t-orig { opacity: 0; }
  .ld-img-t-new, .ld-ocr-badge { opacity: 1; }
}
</style>
