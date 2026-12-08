<script setup lang="ts">
const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="ld-frame ld-web">
    <div class="ld-chrome-bar ld-web-bar">
      <span class="ld-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="ld-url">blog.example.org/designing-for-reading</span>

      <span class="ld-keycap-group ld-web-hotkey" aria-hidden="true">
        <kbd class="ld-keycap ld-web-k1">⌥/Alt</kbd>
        <span class="ld-keycap-plus">+</span>
        <kbd class="ld-keycap ld-web-k2">T</kbd>
      </span>

      <span class="ld-web-mode-btn">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M9.5 17h-5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2H12a2 2 0 0 1 2 2v3" />
          <rect x="9.5" y="8" width="12" height="13" rx="2" />
        </svg>
        <span class="ld-web-mode-swap">
          <span class="ld-web-mode-a">{{ t('双语对照', 'Bilingual') }}</span>
          <span class="ld-web-mode-b">{{ t('仅译文', 'Translation only') }}</span>
        </span>
        <span class="ld-ripple ld-web-ripple"></span>
      </span>
    </div>

    <div class="ld-web-body ld-lock">
      <!-- Invisible bilingual sizer locks frame height to 0px shift across all modes -->
      <div class="ld-sizer ld-web-article" aria-hidden="true">
        <h4 class="ld-web-h">
          {{ t('Reading across languages without losing your place.', '跨语言阅读，不再打断思绪。') }}
        </h4>
        <div class="ld-web-para">
          <p class="ld-orig ld-web-orig-static">
            {{
              t(
                'A calm bilingual layout keeps the original rhythm intact while translations appear right underneath.',
                '克制的双语排版完整保留原有节奏，译文自然出现在每段下方。'
              )
            }}
          </p>
          <p class="ld-tr">
            {{
              t(
                '克制的双语排版完整保留原有节奏，译文自然出现在每段下方。',
                'A calm bilingual layout keeps the original rhythm intact while translations appear right underneath.'
              )
            }}
          </p>
        </div>
        <div class="ld-web-para">
          <p class="ld-orig ld-web-orig-static">
            {{
              t(
                'Switch between bilingual and translation-only mode anytime with a single click.',
                '随时一键在「双语对照」和「仅译文」之间切换，无需重新请求。'
              )
            }}
          </p>
          <p class="ld-tr">
            {{
              t(
                '随时一键在「双语对照」和「仅译文」之间切换，无需重新请求。',
                'Switch between bilingual and translation-only mode anytime with a single click.'
              )
            }}
          </p>
        </div>
      </div>

      <div class="ld-live ld-web-article">
        <h4 class="ld-web-h">
          {{ t('Reading across languages without losing your place.', '跨语言阅读，不再打断思绪。') }}
        </h4>
        <div class="ld-web-para">
          <div class="ld-web-orig-wrap">
            <p class="ld-orig ld-collapse-inner">
              {{
                t(
                  'A calm bilingual layout keeps the original rhythm intact while translations appear right underneath.',
                  '克制的双语排版完整保留原有节奏，译文自然出现在每段下方。'
                )
              }}
            </p>
          </div>
          <div class="ld-web-tr-wrap ld-web-tr-1">
            <p class="ld-tr ld-collapse-inner">
              {{
                t(
                  '克制的双语排版完整保留原有节奏，译文自然出现在每段下方。',
                  'A calm bilingual layout keeps the original rhythm intact while translations appear right underneath.'
                )
              }}
            </p>
          </div>
        </div>
        <div class="ld-web-para">
          <div class="ld-web-orig-wrap">
            <p class="ld-orig ld-collapse-inner">
              {{
                t(
                  'Switch between bilingual and translation-only mode anytime with a single click.',
                  '随时一键在「双语对照」和「仅译文」之间切换，无需重新请求。'
                )
              }}
            </p>
          </div>
          <div class="ld-web-tr-wrap ld-web-tr-2">
            <p class="ld-tr ld-collapse-inner">
              {{
                t(
                  '随时一键在「双语对照」和「仅译文」之间切换，无需重新请求。',
                  'Switch between bilingual and translation-only mode anytime with a single click.'
                )
              }}
            </p>
          </div>
        </div>
      </div>
    </div>

    <span class="ld-ptr ld-ptr-arrow ld-web-ptr" aria-hidden="true">
      <svg viewBox="0 0 20 22">
        <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
      </svg>
    </span>
  </div>

  <!-- 4. selection-live: I-beam drags across phrase (relative to phrase!) -> FluentRead icon pops -> arrow clicks -> Selection Card opens -->
</template>

<style scoped>
/* ==========================================================================
   3. webpage-live (8.8s cycle) — Alt+T press -> bilingual -> click toggle -> originals ACTUALLY collapse
   ========================================================================== */
.ld-web-k1,
.ld-web-k2 {
  animation: ld-web-key-press 8.8s ease-in-out infinite;
}

.ld-web-mode-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface, #ffffff);
  color: var(--fr-docs-ink, #172033);
  font-size: 11px;
  font-weight: 600;
  flex-shrink: 0;
  animation: ld-web-mode-pill 8.8s ease-in-out infinite;
}

.ld-web-mode-btn svg {
  width: 13px;
  height: 13px;
  color: var(--vp-c-brand-1, #d4235a);
}

.ld-web-mode-swap {
  display: grid;
}

.ld-web-mode-a,
.ld-web-mode-b {
  grid-area: 1 / 1;
  white-space: nowrap;
}

.ld-web-mode-a {
  animation: ld-web-mode-a 8.8s ease-in-out infinite;
}

.ld-web-mode-b {
  animation: ld-web-mode-b 8.8s ease-in-out infinite;
}

.ld-web-ripple {
  left: 50%;
  top: 50%;
  animation: ld-web-ripple-anim 8.8s ease-out infinite;
}

.ld-web-body {
  background: var(--fr-docs-surface, #ffffff);
}

.ld-web-article {
  padding: 18px 22px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ld-web-h {
  font-size: 15.5px;
  font-weight: 700;
  color: var(--fr-docs-ink, #172033);
  line-height: 1.35;
}

.ld-web-para {
  display: flex;
  flex-direction: column;
}

.ld-web-orig-static {
  margin-bottom: 6px;
}

.ld-web-orig-wrap {
  display: grid;
  grid-template-rows: 1fr;
  animation: ld-web-orig-collapse 8.8s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-web-tr-wrap {
  display: grid;
  grid-template-rows: 0fr;
  animation: ld-web-tr-show 8.8s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-web-tr-2 {
  animation-delay: 0.14s;
}

.ld-web-ptr {
  top: 0;
  right: 0;
  animation: ld-web-ptr-move 8.8s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

@keyframes ld-web-key-press {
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

@keyframes ld-web-ptr-move {
  0%, 44% {
    opacity: 0;
    transform: translate(-110px, 118px) scale(1);
  }
  51% {
    opacity: 1;
    transform: translate(-44px, 18px) scale(1);
  }
  54% {
    opacity: 1;
    transform: translate(-44px, 20px) scale(0.9);
  }
  58%, 68% {
    opacity: 1;
    transform: translate(-44px, 18px) scale(1);
  }
  75%, 100% {
    opacity: 0;
    transform: translate(-88px, 78px) scale(1);
  }
}

@keyframes ld-web-ripple-anim {
  0%, 52% { opacity: 0; transform: scale(0.3); }
  55% { opacity: 0.95; transform: scale(0.85); }
  64%, 100% { opacity: 0; transform: scale(1.7); }
}

@keyframes ld-web-mode-pill {
  0%, 53% {
    border-color: var(--fr-docs-line, #e7eaf1);
    background: var(--fr-docs-surface, #ffffff);
    color: var(--fr-docs-ink, #172033);
  }
  56%, 86% {
    border-color: var(--fr-docs-brand-border, #f3cdd9);
    background: var(--fr-docs-brand-soft, #fff0f5);
    color: var(--vp-c-brand-1, #d4235a);
  }
  92%, 100% {
    border-color: var(--fr-docs-line, #e7eaf1);
    background: var(--fr-docs-surface, #ffffff);
    color: var(--fr-docs-ink, #172033);
  }
}

@keyframes ld-web-mode-a {
  0%, 54% { opacity: 1; }
  57%, 86% { opacity: 0; }
  92%, 100% { opacity: 1; }
}

@keyframes ld-web-mode-b {
  0%, 54% { opacity: 0; }
  57%, 86% { opacity: 1; }
  92%, 100% { opacity: 0; }
}

@keyframes ld-web-orig-collapse {
  0%, 55% {
    grid-template-rows: 1fr;
    opacity: 1;
    margin-bottom: 6px;
  }
  63%, 84% {
    grid-template-rows: 0fr;
    opacity: 0;
    margin-bottom: 0;
  }
  93%, 100% {
    grid-template-rows: 1fr;
    opacity: 1;
    margin-bottom: 6px;
  }
}

@keyframes ld-web-tr-show {
  0%, 16% {
    grid-template-rows: 0fr;
    opacity: 0;
    transform: translateY(-4px);
  }
  25%, 85% {
    grid-template-rows: 1fr;
    opacity: 1;
    transform: translateY(0);
  }
  94%, 100% {
    grid-template-rows: 0fr;
    opacity: 0;
    transform: translateY(-4px);
  }
}

@container (max-width: 560px) {
  .ld-web-hotkey {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ld-web-k1,
  .ld-web-k2,
  .ld-web-mode-btn,
  .ld-web-mode-a,
  .ld-web-mode-b,
  .ld-web-orig-wrap,
  .ld-web-tr-wrap {
    animation: none !important;
  }

  .ld-web-orig-wrap { grid-template-rows: 1fr; opacity: 1; margin-bottom: 6px; }
  .ld-web-tr-wrap { grid-template-rows: 1fr; opacity: 1; }
  .ld-web-mode-a { opacity: 1; }
  .ld-web-mode-b { opacity: 0; }
}
</style>
