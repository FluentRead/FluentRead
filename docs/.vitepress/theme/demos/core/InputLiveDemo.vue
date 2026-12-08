<script setup lang="ts">
const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="ld-frame ld-input">
    <div class="ld-chat-box">
      <div class="ld-chat-header">
        <div class="ld-chat-ch">
          <strong># product-design</strong>
          <span class="ld-pill-badge ld-pill-neutral">{{ t('中文 → EN', 'ZH → EN') }}</span>
        </div>
        <span class="ld-pill-badge ld-pill-success ld-input-toast">
          ✓ {{ t('已译回 · 绝不自动发送', 'Translated · Never auto-sends') }}
        </span>
      </div>

      <div class="ld-chat-field">
        <span class="ld-chat-shimmer" aria-hidden="true"></span>
        <p class="ld-typed-src">
          <span>明天下午三点开会，我们一起核对方案。</span><span class="ld-caret ld-caret-src" aria-hidden="true"></span>
        </p>
        <p class="ld-typed-dst">
          <span>Let's meet tomorrow at 3 PM to review the plan.</span><span class="ld-caret ld-caret-dst" aria-hidden="true"></span>
        </p>
      </div>

      <div class="ld-chat-foot">
        <div class="ld-space-rig">
          <kbd class="ld-keycap ld-space-bar">
            <span>Space</span>
            <span class="ld-ripple ld-space-ripple"></span>
          </kbd>
          <span class="ld-space-counter" aria-hidden="true">
            <i class="ld-sc-1">1/3</i>
            <i class="ld-sc-2">2/3</i>
            <i class="ld-sc-3">3/3</i>
          </span>
        </div>
        <div class="ld-send-group">
          <small class="ld-send-safe">{{ t('手动确认', 'Manual send') }}</small>
          <span class="ld-send-btn">{{ t('发送', 'Send') }}</span>
        </div>
      </div>
    </div>
  </div>

  <!-- 7. image-live: Arrow hovers poster -> image-translate badge pops & clicks -> local OCR scan sweeps -> bubble text replaces in place -->
</template>

<style scoped>
/* ==========================================================================
   6. input-live (7.8s cycle) — Caret at end -> 1/3 2/3 3/3 Space taps -> morph to EN -> Send untouched
   ========================================================================== */
.ld-chat-box {
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ld-chat-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.ld-chat-ch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--fr-docs-ink, #172033);
}

.ld-input-toast {
  animation: ld-input-toast-show 7.8s ease-in-out infinite;
}

.ld-chat-field {
  position: relative;
  display: grid;
  align-items: center;
  min-height: 54px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-line-strong, #d2d7e2);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  overflow: hidden;
  animation: ld-chat-field-border 7.8s ease-in-out infinite;
}

.ld-chat-shimmer {
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, transparent, rgba(239, 71, 118, 0.16), transparent);
  transform: translateX(-100%);
  pointer-events: none;
  animation: ld-chat-shimmer-pass 7.8s ease-in-out infinite;
}

.ld-typed-src,
.ld-typed-dst {
  grid-area: 1 / 1;
  font-size: 13.5px;
  line-height: 1.5;
}

.ld-typed-src {
  color: var(--fr-docs-ink, #172033);
  animation: ld-typed-src-fade 7.8s ease-in-out infinite;
}

.ld-typed-dst {
  color: var(--vp-c-brand-1, #d4235a);
  font-weight: 500;
  animation: ld-typed-dst-fade 7.8s ease-in-out infinite;
}

.ld-caret {
  display: inline-block;
  width: 1.5px;
  height: 15px;
  margin-left: 2px;
  vertical-align: -2px;
  background: var(--vp-c-brand-1, #d4235a);
  animation: ld-caret-blink 0.9s steps(2, start) infinite;
}

.ld-chat-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.ld-space-rig {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.ld-space-bar {
  position: relative;
  min-width: 78px;
  height: 26px;
  animation: ld-space-tap3 7.8s ease-in-out infinite;
}

.ld-space-ripple {
  left: 50%;
  top: 50%;
  animation: ld-space-ripples 7.8s ease-out infinite;
}

.ld-space-counter {
  display: grid;
  min-width: 30px;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--vp-c-brand-1, #d4235a);
}

.ld-space-counter i {
  grid-area: 1 / 1;
  font-style: normal;
}

.ld-sc-1 { animation: ld-sc1 7.8s linear infinite; }
.ld-sc-2 { animation: ld-sc2 7.8s linear infinite; }
.ld-sc-3 { animation: ld-sc3 7.8s linear infinite; }

.ld-send-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.ld-send-safe {
  font-size: 10.5px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-send-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 5px 14px;
  border-radius: 7px;
  border: 1px solid var(--fr-docs-line-strong, #d2d7e2);
  background: var(--fr-docs-surface, #ffffff);
  color: var(--fr-docs-muted, #5d6678);
  font-size: 11.5px;
  font-weight: 600;
}

@keyframes ld-caret-blink {
  0%, 49% { opacity: 1; }
  50%, 100% { opacity: 0; }
}

@keyframes ld-space-tap3 {
  0%, 21%, 28%, 31%, 38%, 41%, 48%, 100% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
  24%, 34%, 44% {
    transform: translateY(2px);
    border-bottom-width: 1px;
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand, #ef4776);
    color: var(--vp-c-brand-1, #d4235a);
  }
}

@keyframes ld-space-ripples {
  0%, 22% { opacity: 0; transform: scale(0.3); }
  25% { opacity: 0.9; transform: scale(0.9); }
  30% { opacity: 0; transform: scale(1.65); }
  32% { opacity: 0; transform: scale(0.3); }
  35% { opacity: 0.9; transform: scale(0.9); }
  40% { opacity: 0; transform: scale(1.65); }
  42% { opacity: 0; transform: scale(0.3); }
  45% { opacity: 0.95; transform: scale(0.95); }
  52%, 100% { opacity: 0; transform: scale(1.75); }
}

@keyframes ld-sc1 {
  0%, 22% { opacity: 0; }
  24%, 32% { opacity: 1; }
  33%, 100% { opacity: 0; }
}

@keyframes ld-sc2 {
  0%, 32% { opacity: 0; }
  34%, 42% { opacity: 1; }
  43%, 100% { opacity: 0; }
}

@keyframes ld-sc3 {
  0%, 42% { opacity: 0; }
  44%, 64% { opacity: 1; }
  70%, 100% { opacity: 0; }
}

@keyframes ld-chat-shimmer-pass {
  0%, 46% { transform: translateX(-100%); }
  58%, 100% { transform: translateX(120%); }
}

@keyframes ld-chat-field-border {
  0%, 47% { border-color: var(--fr-docs-line-strong, #d2d7e2); }
  52%, 88% { border-color: var(--fr-docs-brand-border, #f3cdd9); }
  94%, 100% { border-color: var(--fr-docs-line-strong, #d2d7e2); }
}

@keyframes ld-typed-src-fade {
  0%, 48% { opacity: 1; transform: translateY(0); }
  53%, 88% { opacity: 0; transform: translateY(-4px); }
  94%, 100% { opacity: 1; transform: translateY(0); }
}

@keyframes ld-typed-dst-fade {
  0%, 49% { opacity: 0; transform: translateY(4px); }
  55%, 88% { opacity: 1; transform: translateY(0); }
  94%, 100% { opacity: 0; transform: translateY(4px); }
}

@keyframes ld-input-toast-show {
  0%, 51% { opacity: 0; transform: translateY(3px); }
  57%, 88% { opacity: 1; transform: translateY(0); }
  94%, 100% { opacity: 0; transform: translateY(3px); }
}

@media (prefers-reduced-motion: reduce) {
  .ld-input-toast,
  .ld-chat-field,
  .ld-chat-shimmer,
  .ld-typed-src,
  .ld-typed-dst,
  .ld-caret,
  .ld-space-bar,
  .ld-sc-1,
  .ld-sc-2,
  .ld-sc-3 {
    animation: none !important;
  }

  .ld-typed-src { opacity: 0; }
  .ld-typed-dst { opacity: 1; }
  .ld-input-toast { opacity: 1; }
  .ld-sc-1, .ld-sc-2 { opacity: 0; }
  .ld-sc-3 { opacity: 1; }
}
</style>
