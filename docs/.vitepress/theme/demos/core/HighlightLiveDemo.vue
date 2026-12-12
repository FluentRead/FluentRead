<script setup lang="ts">
const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="ld-frame ld-hl">
    <div class="ld-chrome-bar ld-hl-bar">
      <span class="ld-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="ld-url">blog.example.org/local-first-reading</span>
      <span class="ld-keycap-group ld-hl-hotkey" aria-hidden="true">
        <kbd class="ld-keycap ld-hl-k1">Alt</kbd>
        <span class="ld-keycap-plus">+</span>
        <kbd class="ld-keycap ld-hl-k2">H</kbd>
      </span>
      <span class="ld-pill-badge ld-pill-success ld-hl-local">
        {{ t('本机分析 · 0 上传', 'On-device · 0 upload') }}
      </span>
    </div>

    <div class="ld-hl-stage">
      <div class="ld-hl-beam" aria-hidden="true"></div>
      <p class="ld-hl-p">
        Long technical posts often hide the main point inside dense prose.
        <mark class="ld-hl-span ld-hls-1">Smart Highlighting ranks key concepts locally</mark>
        so your eyes land on what matters first.
      </p>
      <p class="ld-hl-p">
        Because scoring runs in your browser,
        <mark class="ld-hl-span ld-hls-2">zero page text leaves your device</mark>
        and you can
        <mark class="ld-hl-span ld-hls-3">skim 3× faster before translating in full</mark>.
      </p>
      <div class="ld-hl-foot">
        <span class="ld-hl-count">{{ t('已标出 3 处重点 · 本机评分', '3 key concepts highlighted · Local scoring') }}</span>
      </div>
    </div>
  </div>

  <!-- 12. hotkey-live: 3 clear tactile keycap press cycles (Alt/⌥+T, Control, Shift+Z) immediately triggering live scenes -->
</template>

<style scoped>
/* ==========================================================================
   11. highlight-live (7.6s cycle) — Alt+H press -> sweep beam -> 3 inline highlights (padding: 1px 0) + local badge
   ========================================================================== */
.ld-hl-k1,
.ld-hl-k2 {
  animation: ld-hl-key-press 7.6s ease-in-out infinite;
}

.ld-hl-local {
  animation: ld-hl-badge-glow 7.6s ease-in-out infinite;
}

.ld-hl-stage {
  position: relative;
  padding: 18px 22px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow: hidden;
}

.ld-hl-beam {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 68px;
  left: -80px;
  background: linear-gradient(90deg, transparent, rgba(239, 71, 118, 0.16), transparent);
  pointer-events: none;
  z-index: 4;
  animation: ld-hl-sweep 7.6s ease-in-out infinite;
}

.ld-hl-p {
  position: relative;
  z-index: 2;
  font-size: 13.5px;
  line-height: 1.72;
  color: var(--fr-docs-ink, #172033);
}

.ld-hl-span {
  padding: 1px 0;
  border-radius: 3px;
  background-color: transparent;
  color: inherit;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
}

.ld-hls-1 { animation: ld-hls-1-on 7.6s ease-in-out infinite; }
.ld-hls-2 { animation: ld-hls-2-on 7.6s ease-in-out infinite; }
.ld-hls-3 { animation: ld-hls-3-on 7.6s ease-in-out infinite; }

.ld-hl-foot {
  padding-top: 4px;
  font-size: 11px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-hl-count {
  animation: ld-hl-count-show 7.6s ease-in-out infinite;
}

@keyframes ld-hl-key-press {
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

@keyframes ld-hl-sweep {
  0%, 20% { opacity: 0; left: -80px; }
  24% { opacity: 1; left: -40px; }
  52% { opacity: 1; left: 105%; }
  56%, 100% { opacity: 0; left: 105%; }
}

@keyframes ld-hls-1-on {
  0%, 28% { background-color: transparent; }
  34%, 88% { background-color: rgba(239, 71, 118, 0.16); }
  94%, 100% { background-color: transparent; }
}

@keyframes ld-hls-2-on {
  0%, 36% { background-color: transparent; }
  42%, 88% { background-color: rgba(239, 71, 118, 0.16); }
  94%, 100% { background-color: transparent; }
}

@keyframes ld-hls-3-on {
  0%, 44% { background-color: transparent; }
  50%, 88% { background-color: rgba(239, 71, 118, 0.16); }
  94%, 100% { background-color: transparent; }
}

@keyframes ld-hl-badge-glow {
  0%, 22% { opacity: 0.55; transform: scale(0.98); }
  30%, 88% { opacity: 1; transform: scale(1); }
  94%, 100% { opacity: 0.55; transform: scale(0.98); }
}

@keyframes ld-hl-count-show {
  0%, 45% { opacity: 0.4; }
  52%, 88% { opacity: 1; color: var(--vp-c-brand-1, #d4235a); }
  94%, 100% { opacity: 0.4; }
}

@container (max-width: 560px) {
  .ld-hl-hotkey {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ld-hl-k1,
  .ld-hl-k2,
  .ld-hl-local,
  .ld-hl-beam,
  .ld-hls-1,
  .ld-hls-2,
  .ld-hls-3,
  .ld-hl-count {
    animation: none !important;
  }

  .ld-hl-beam { opacity: 0; }
  .ld-hls-1, .ld-hls-2, .ld-hls-3 { background-color: rgba(239, 71, 118, 0.16); }
  .ld-hl-local, .ld-hl-count { opacity: 1; }
}
</style>
