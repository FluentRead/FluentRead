<script setup lang="ts">
import { withBase } from 'vitepress'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="ld-frame ld-sel">
    <div class="ld-sel-stage">
      <p class="ld-sel-text">
        <span>{{ t('Great tools stay quiet until you need them. ', '良い道具は必要な時まで静かに寄り添う。') }}</span>
        <span class="ld-sel-phrase">
          <span class="ld-sel-hl" aria-hidden="true"></span>
          <span class="ld-sel-phrase-text">{{ t('Stay curious about the world.', '好奇心は世界への扉を開く。') }}</span>

          <!-- I-beam cursor positioned strictly relative to .ld-sel-phrase -->
          <span class="ld-ptr ld-ptr-ibeam ld-sel-ibeam" aria-hidden="true">
            <svg viewBox="0 0 14 20">
              <path d="M4 2h6M7 2v16M4 18h6" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round" />
              <path d="M4 2h6M7 2v16M4 18h6" fill="none" stroke="#172033" stroke-width="1.8" stroke-linecap="round" />
            </svg>
          </span>

          <!-- Floating FluentRead trigger icon right beside the selected phrase -->
          <span class="ld-sel-trigger" aria-hidden="true">
            <img :src="withBase('/brand-icon.webp')" width="15" height="15" alt="" />
            <span class="ld-ripple ld-sel-ripple"></span>
          </span>

          <!-- Arrow pointer clicking the floating trigger icon -->
          <span class="ld-ptr ld-ptr-arrow ld-sel-arrow" aria-hidden="true">
            <svg viewBox="0 0 20 22">
              <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
            </svg>
          </span>
        </span>
        <span>{{ t(' Keep exploring every day.', ' 毎日少しずつ探求しよう。') }}</span>
      </p>

      <div class="ld-sel-card">
        <div class="ld-sel-card-head">
          <div class="ld-sel-card-title">
            <img :src="withBase('/brand-icon.webp')" width="16" height="16" alt="" />
            <strong>{{ t('划词翻译', 'Selection') }}</strong>
            <span class="ld-sel-wave" aria-hidden="true"><i></i><i></i><i></i></span>
          </div>
          <div class="ld-sel-tabs">
            <span class="ld-sel-tab-active">{{ t('译文', 'Translate') }}</span>
            <span>{{ t('句法', 'Grammar') }}</span>
            <span>{{ t('收藏', 'Save') }}</span>
            <span>AI</span>
          </div>
        </div>
        <p class="ld-sel-orig">{{ t('Stay curious about the world.', '好奇心は世界への扉を開く。') }}</p>
        <p class="ld-sel-tr">{{ t('对世界保持好奇。', 'Curiosity opens the door to the world.') }}</p>
      </div>
    </div>
  </div>

  <!-- 5. hover-live: Real arrow glides onto P1 -> Control keycap presses -> P1 highlights & translates -> glides to P2 -> focus transfers -->
</template>

<style scoped>
/* ==========================================================================
   4. selection-live (7.6s cycle) — I-beam relative to phrase -> icon pops -> arrow clicks -> card opens
   ========================================================================== */
.ld-sel-stage {
  padding: 20px 22px 22px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.ld-sel-text {
  font-size: 14px;
  line-height: 1.75;
  color: var(--fr-docs-ink, #172033);
}

.ld-sel-phrase {
  position: relative;
  display: inline-block;
  padding: 0 2px;
  z-index: 1;
}

.ld-sel-phrase-text {
  position: relative;
  z-index: 2;
}

.ld-sel-hl {
  position: absolute;
  inset: 1px 0;
  border-radius: 4px;
  background: var(--fr-docs-brand-soft, #fff0f5);
  box-shadow: inset 0 0 0 1px var(--fr-docs-brand-border, #f3cdd9);
  transform-origin: left center;
  z-index: 1;
  animation: ld-sel-hl-sweep 7.6s ease-in-out infinite;
}

.ld-sel-ibeam {
  top: 2px;
  left: 0;
  animation: ld-sel-ibeam-drag 7.6s ease-in-out infinite;
}

.ld-sel-trigger {
  position: absolute;
  top: -26px;
  right: -6px;
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  box-shadow: 0 4px 12px rgba(22, 27, 38, 0.14);
  z-index: 10;
  animation: ld-sel-trigger-pop 7.6s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-sel-ripple {
  left: 50%;
  top: 50%;
  animation: ld-sel-ripple-anim 7.6s ease-out infinite;
}

.ld-sel-arrow {
  top: -16px;
  right: -12px;
  animation: ld-sel-arrow-click 7.6s ease-in-out infinite;
}

.ld-sel-card {
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  border-radius: 10px;
  padding: 12px 14px;
  background: var(--fr-docs-surface, #ffffff);
  box-shadow: var(--fr-docs-shadow-md, 0 8px 24px rgba(22, 27, 38, 0.1));
  display: flex;
  flex-direction: column;
  gap: 8px;
  animation: ld-sel-card-open 7.6s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-sel-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.ld-sel-card-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--fr-docs-ink, #172033);
}

.ld-sel-wave {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 12px;
  margin-left: 2px;
}

.ld-sel-wave i {
  width: 2.5px;
  height: 6px;
  border-radius: 99px;
  background: var(--fr-docs-brand, #ef4776);
  animation: ld-wave-bar 1.1s ease-in-out infinite;
}

.ld-sel-wave i:nth-child(2) { animation-delay: 0.18s; }
.ld-sel-wave i:nth-child(3) { animation-delay: 0.36s; }

.ld-sel-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10.5px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-sel-tabs span {
  padding: 2px 6px;
  border-radius: 5px;
}

.ld-sel-tab-active {
  background: var(--fr-docs-brand-soft, #fff0f5);
  color: var(--vp-c-brand-1, #d4235a);
  font-weight: 600;
}

.ld-sel-orig {
  font-size: 12px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-sel-tr {
  font-size: 14px;
  font-weight: 600;
  color: var(--vp-c-brand-1, #d4235a);
}

@keyframes ld-sel-hl-sweep {
  0%, 10% { transform: scaleX(0); opacity: 0; }
  12% { transform: scaleX(0); opacity: 1; }
  30%, 88% { transform: scaleX(1); opacity: 1; }
  95%, 100% { transform: scaleX(0); opacity: 0; }
}

@keyframes ld-sel-ibeam-drag {
  0%, 8% { opacity: 0; left: 0%; }
  11% { opacity: 1; left: 0%; }
  30% { opacity: 1; left: 98%; }
  35%, 100% { opacity: 0; left: 98%; }
}

@keyframes ld-sel-trigger-pop {
  0%, 30% { opacity: 0; transform: translateY(4px) scale(0.75); }
  36%, 54% { opacity: 1; transform: translateY(0) scale(1); }
  60%, 100% { opacity: 0; transform: translateY(-2px) scale(0.88); }
}

@keyframes ld-sel-arrow-click {
  0%, 36% { opacity: 0; transform: translate(26px, 24px) scale(1); }
  44% { opacity: 1; transform: translate(-2px, 0) scale(1); }
  47% { opacity: 1; transform: translate(-2px, 2px) scale(0.9); }
  52% { opacity: 1; transform: translate(-2px, 0) scale(1); }
  59%, 100% { opacity: 0; transform: translate(18px, 16px) scale(1); }
}

@keyframes ld-sel-ripple-anim {
  0%, 45% { opacity: 0; transform: scale(0.3); }
  48% { opacity: 0.95; transform: scale(0.85); }
  57%, 100% { opacity: 0; transform: scale(1.7); }
}

@keyframes ld-sel-card-open {
  0%, 48% { opacity: 0; transform: translateY(8px) scale(0.98); }
  55%, 88% { opacity: 1; transform: translateY(0) scale(1); }
  95%, 100% { opacity: 0; transform: translateY(6px) scale(0.98); }
}

@keyframes ld-wave-bar {
  0%, 100% { transform: scaleY(0.5); }
  50% { transform: scaleY(1.7); }
}

@media (prefers-reduced-motion: reduce) {
  .ld-sel-hl,
  .ld-sel-trigger,
  .ld-sel-card,
  .ld-sel-wave i {
    animation: none !important;
  }

  .ld-sel-hl { transform: scaleX(1); opacity: 1; }
  .ld-sel-trigger { opacity: 0; }
  .ld-sel-card { opacity: 1; transform: none; }
}
</style>
