<script setup lang="ts">
const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="ld-frame ld-hover">
    <div class="ld-hover-stage ld-lock">
      <!-- Invisible expanded sizer locks stage height to 0px shift -->
      <div class="ld-sizer ld-hover-list" aria-hidden="true">
        <div class="ld-hover-p">
          <p class="ld-orig">
            {{
              t(
                'Hover over any unfamiliar paragraph and press Control to see its translation immediately.',
                '把鼠标停在任意看不懂的段落上，轻按 Control 就能立刻展开这一段的译文。'
              )
            }}
          </p>
          <p class="ld-tr">
            {{
              t(
                '把鼠标停在任意看不懂的段落上，轻按 Control 就能立刻看到译文。',
                'Hover over any unfamiliar paragraph and press Control to see its translation immediately.'
              )
            }}
          </p>
        </div>
        <div class="ld-hover-p">
          <p class="ld-orig">
            {{
              t(
                'Keep holding Control as you glide down to translate the next paragraph effortlessly.',
                '顺手把鼠标移到下一段再按 Control，焦点随之切换并流畅译出。'
              )
            }}
          </p>
          <p class="ld-tr">
            {{
              t(
                '按住 Control 顺手往下移，焦点自然切到下一段并流畅译出。',
                'Move down to the next paragraph with Control — focus transfers cleanly and translates on the spot.'
              )
            }}
          </p>
        </div>
      </div>

      <div class="ld-live ld-hover-list">
        <div class="ld-hover-p ld-hp-1">
          <p class="ld-orig">
            {{
              t(
                'Hover over any unfamiliar paragraph and press Control to see its translation immediately.',
                '把鼠标停在任意看不懂的段落上，轻按 Control 就能立刻展开这一段的译文。'
              )
            }}
          </p>
          <div class="ld-htr-wrap ld-htr-1">
            <p class="ld-tr ld-collapse-inner">
              {{
                t(
                  '把鼠标停在任意看不懂的段落上，轻按 Control 就能立刻看到译文。',
                  'Hover over any unfamiliar paragraph and press Control to see its translation immediately.'
                )
              }}
            </p>
          </div>
        </div>

        <div class="ld-hover-p ld-hp-2">
          <p class="ld-orig">
            {{
              t(
                'Keep holding Control as you glide down to translate the next paragraph effortlessly.',
                '顺手把鼠标移到下一段再按 Control，焦点随之切换并流畅译出。'
              )
            }}
          </p>
          <div class="ld-htr-wrap ld-htr-2">
            <p class="ld-tr ld-collapse-inner">
              {{
                t(
                  '按住 Control 顺手往下移，焦点自然切到下一段并流畅译出。',
                  'Move down to the next paragraph with Control — focus transfers cleanly and translates on the spot.'
                )
              }}
            </p>
          </div>
        </div>
      </div>

      <!-- Pointer + paired tactile Control keycap moving together -->
      <div class="ld-hover-cursor-rig" aria-hidden="true">
        <span class="ld-ptr ld-ptr-arrow ld-hover-ptr">
          <svg viewBox="0 0 20 22">
            <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
          </svg>
        </span>
        <kbd class="ld-keycap ld-hover-ctrl">Control</kbd>
      </div>
    </div>
  </div>

  <!-- 6. input-live: Blinking caret at end of source text -> 1/3 -> 2/3 -> 3/3 Space taps -> morphs to EN while Send stays untouched -->
</template>

<style scoped>
/* ==========================================================================
   5. hover-live (8.0s cycle) — Arrow + Control on P1 -> transfers cleanly to P2
   ========================================================================== */
.ld-hover-stage {
  position: relative;
}

.ld-hover-list {
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ld-hover-p {
  padding: 11px 13px;
  border-radius: 9px;
  border: 1px solid transparent;
  background: transparent;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ld-hp-1 {
  animation: ld-hp1-focus 8s ease-in-out infinite;
}

.ld-hp-2 {
  animation: ld-hp2-focus 8s ease-in-out infinite;
}

.ld-htr-wrap {
  display: grid;
  grid-template-rows: 0fr;
}

.ld-htr-1 {
  animation: ld-htr1-reveal 8s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-htr-2 {
  animation: ld-htr2-reveal 8s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-hover-cursor-rig {
  position: absolute;
  top: 0;
  left: 0;
  display: inline-flex;
  align-items: flex-start;
  gap: 6px;
  pointer-events: none;
  z-index: 20;
  animation: ld-hover-rig-move 8s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

.ld-hover-ptr {
  position: static;
}

.ld-hover-ctrl {
  margin-top: 8px;
  animation: ld-hover-ctrl-press 8s ease-in-out infinite;
}

@keyframes ld-hover-rig-move {
  0%, 8% { opacity: 0; transform: translate(34px, 6px); }
  14%, 44% { opacity: 1; transform: translate(110px, 30px); }
  54%, 84% { opacity: 1; transform: translate(118px, 128px); }
  92%, 100% { opacity: 0; transform: translate(118px, 146px); }
}

@keyframes ld-hover-ctrl-press {
  0%, 15% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
  18%, 26% {
    transform: translateY(2px);
    border-bottom-width: 1px;
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand, #ef4776);
    color: var(--vp-c-brand-1, #d4235a);
  }
  31%, 54% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
  57%, 65% {
    transform: translateY(2px);
    border-bottom-width: 1px;
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand, #ef4776);
    color: var(--vp-c-brand-1, #d4235a);
  }
  70%, 100% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
}

@keyframes ld-hp1-focus {
  0%, 15% {
    background: transparent;
    border-color: transparent;
  }
  19%, 47% {
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand-border, #f3cdd9);
  }
  53%, 100% {
    background: transparent;
    border-color: transparent;
  }
}

@keyframes ld-hp2-focus {
  0%, 53% {
    background: transparent;
    border-color: transparent;
  }
  57%, 86% {
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand-border, #f3cdd9);
  }
  94%, 100% {
    background: transparent;
    border-color: transparent;
  }
}

@keyframes ld-htr1-reveal {
  0%, 18% { grid-template-rows: 0fr; opacity: 0; transform: translateY(-4px); }
  26%, 88% { grid-template-rows: 1fr; opacity: 1; transform: translateY(0); }
  95%, 100% { grid-template-rows: 0fr; opacity: 0; transform: translateY(-4px); }
}

@keyframes ld-htr2-reveal {
  0%, 57% { grid-template-rows: 0fr; opacity: 0; transform: translateY(-4px); }
  65%, 88% { grid-template-rows: 1fr; opacity: 1; transform: translateY(0); }
  95%, 100% { grid-template-rows: 0fr; opacity: 0; transform: translateY(-4px); }
}

@media (prefers-reduced-motion: reduce) {
  .ld-hp-1,
  .ld-hp-2,
  .ld-htr-1,
  .ld-htr-2,
  .ld-hover-cursor-rig,
  .ld-hover-ctrl {
    animation: none !important;
  }

  .ld-hover-cursor-rig { display: none; }
  .ld-hp-1 { background: var(--fr-docs-brand-soft, #fff0f5); border-color: var(--fr-docs-brand-border, #f3cdd9); }
  .ld-htr-1, .ld-htr-2 { grid-template-rows: 1fr; opacity: 1; }
}
</style>
