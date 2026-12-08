<script setup lang="ts">
const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="ld-frame ld-hk">
    <div class="ld-hk-bar">
      <span class="ld-hk-chip ld-hk-c1">
        <span class="ld-keycap-group">
          <kbd class="ld-keycap ld-hk-k1">Alt/⌥</kbd>
          <span class="ld-keycap-plus">+</span>
          <kbd class="ld-keycap ld-hk-k1">T</kbd>
        </span>
        <em>{{ t('全文双语', 'Page bilingual') }}</em>
      </span>

      <span class="ld-hk-chip ld-hk-c2">
        <kbd class="ld-keycap ld-hk-k2">Control</kbd>
        <em>{{ t('悬浮单段', 'Hover paragraph') }}</em>
      </span>

      <span class="ld-hk-chip ld-hk-c3">
        <span class="ld-keycap-group">
          <kbd class="ld-keycap ld-hk-k3">Shift</kbd>
          <span class="ld-keycap-plus">+</span>
          <kbd class="ld-keycap ld-hk-k3">Z</kbd>
        </span>
        <em>{{ t('圈选识图', 'Area crop') }}</em>
      </span>
    </div>

    <div class="ld-hk-stage">
      <!-- Invisible expanded sizers lock stage height to max(Scene1, Scene2, Scene3) -->
      <div class="ld-sizer ld-hk-scene" aria-hidden="true">
        <p class="ld-orig">
          {{ t('Design systems keep interfaces calm and predictable across screens.', '设计系统让界面在不同屏幕下都保持克制、可预期。') }}
        </p>
        <p class="ld-tr">
          {{ t('设计系统让界面在不同屏幕下都保持克制、可预期。', 'Design systems keep interfaces calm and predictable across screens.') }}
        </p>
        <p class="ld-orig ld-hk-gap">
          {{ t('Press once to translate the page, and press again to restore.', '按一次开始全文对照，再按一次立即还原原文。') }}
        </p>
        <p class="ld-tr">
          {{ t('按一次开始全文对照，再按一次立即还原原文。', 'Press once to translate the page, and press again to restore.') }}
        </p>
      </div>
      <div class="ld-sizer ld-hk-scene" aria-hidden="true">
        <p class="ld-orig ld-hk-muted">
          {{ t('Most paragraphs are easy enough to read in the original language.', '大多数段落直接看原文就能顺利理解。') }}
        </p>
        <div class="ld-hk-focus">
          <p class="ld-orig">
            {{ t('Point at one tricky paragraph and tap Control to reveal only that block.', '把鼠标停在卡壳的那一段，轻按 Control 只译这一段。') }}
          </p>
          <p class="ld-tr">
            {{ t('把鼠标停在卡壳的那一段，轻按 Control 只译这一段。', 'Point at one tricky paragraph and tap Control to reveal only that block.') }}
          </p>
        </div>
      </div>

      <!-- Scene 1: Alt/⌥ + T -> Full page bilingual -->
      <div class="ld-hk-scene ld-hk-s1">
        <p class="ld-orig">
          {{ t('Design systems keep interfaces calm and predictable across screens.', '设计系统让界面在不同屏幕下都保持克制、可预期。') }}
        </p>
        <div class="ld-hk-tr-wrap ld-hk-tr-1">
          <p class="ld-tr ld-collapse-inner">
            {{ t('设计系统让界面在不同屏幕下都保持克制、可预期。', 'Design systems keep interfaces calm and predictable across screens.') }}
          </p>
        </div>
        <p class="ld-orig ld-hk-gap">
          {{ t('Press once to translate the page, and press again to restore.', '按一次开始全文对照，再按一次立即还原原文。') }}
        </p>
        <div class="ld-hk-tr-wrap ld-hk-tr-2">
          <p class="ld-tr ld-collapse-inner">
            {{ t('按一次开始全文对照，再按一次立即还原原文。', 'Press once to translate the page, and press again to restore.') }}
          </p>
        </div>
      </div>

      <!-- Scene 2: Control + Arrow hover -> Single paragraph -->
      <div class="ld-hk-scene ld-hk-s2">
        <p class="ld-orig ld-hk-muted">
          {{ t('Most paragraphs are easy enough to read in the original language.', '大多数段落直接看原文就能顺利理解。') }}
        </p>
        <div class="ld-hk-focus">
          <p class="ld-orig">
            {{ t('Point at one tricky paragraph and tap Control to reveal only that block.', '把鼠标停在卡壳的那一段，轻按 Control 只译这一段。') }}
          </p>
          <div class="ld-hk-tr-wrap ld-hk-tr-focus">
            <p class="ld-tr ld-collapse-inner">
              {{ t('把鼠标停在卡壳的那一段，轻按 Control 只译这一段。', 'Point at one tricky paragraph and tap Control to reveal only that block.') }}
            </p>
          </div>
          <span class="ld-ptr ld-ptr-arrow ld-hk-ptr" aria-hidden="true">
            <svg viewBox="0 0 20 22">
              <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
            </svg>
          </span>
        </div>
      </div>

      <!-- Scene 3: Shift + Z + Crosshair drag -> Area crop -->
      <div class="ld-hk-scene ld-hk-s3">
        <div class="ld-hk-crop-wrap">
          <div class="ld-hk-diagram">
            <small>{{ t('FIG. 2 · ARCHITECTURE', '图 2 · 本地架构') }}</small>
            <strong>{{ t('Local OCR + Layout', '本地识图与排版还原') }}</strong>
            <div class="ld-hk-marquee" aria-hidden="true"></div>
            <span class="ld-ptr ld-ptr-crosshair ld-hk-cross" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M12 2v7M12 15v7M2 12h7M15 12h7" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round" />
                <path d="M12 2v7M12 15v7M2 12h7M15 12h7" fill="none" stroke="#172033" stroke-width="1.8" stroke-linecap="round" />
              </svg>
            </span>
          </div>
          <div class="ld-hk-result">
            <small>{{ t('圈选译文', 'Area result') }}</small>
            <strong>{{ t('图 2 · 本地识图与排版', 'Fig. 2 · Local OCR & layout') }}</strong>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* ==========================================================================
   12. hotkey-live (9.6s cycle) — 3 tactile keycap cycles immediately triggering live scenes
   ========================================================================== */
.ld-hk-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  flex-wrap: wrap;
}

.ld-hk-chip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 9px;
  border-radius: 8px;
  border: 1px solid transparent;
  font-size: 11px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-hk-chip em {
  font-style: normal;
  font-weight: 600;
}

.ld-hk-c1 { animation: ld-hk-chip-1 9.6s ease-in-out infinite; }
.ld-hk-c2 { animation: ld-hk-chip-2 9.6s ease-in-out infinite; }
.ld-hk-c3 { animation: ld-hk-chip-3 9.6s ease-in-out infinite; }

.ld-hk-k1 { animation: ld-hk-press-1 9.6s ease-in-out infinite; }
.ld-hk-k2 { animation: ld-hk-press-2 9.6s ease-in-out infinite; }
.ld-hk-k3 { animation: ld-hk-press-3 9.6s ease-in-out infinite; }

.ld-hk-stage {
  position: relative;
  display: grid;
  min-height: 158px;
  padding: 18px 20px;
  align-items: center;
}

.ld-hk-scene {
  grid-area: 1 / 1;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ld-hk-s1 { animation: ld-hk-scene-1 9.6s ease-in-out infinite; }
.ld-hk-s2 { animation: ld-hk-scene-2 9.6s ease-in-out infinite; }
.ld-hk-s3 { animation: ld-hk-scene-3 9.6s ease-in-out infinite; }

.ld-hk-gap {
  margin-top: 6px;
}

.ld-hk-tr-wrap {
  display: grid;
  grid-template-rows: 0fr;
}

.ld-hk-tr-1,
.ld-hk-tr-2 {
  animation: ld-hk-s1-tr 9.6s ease-out infinite;
}

.ld-hk-tr-2 {
  animation-delay: 0.14s;
}

.ld-hk-muted {
  opacity: 0.55;
}

.ld-hk-focus {
  position: relative;
  padding: 10px 12px;
  border-radius: 9px;
  background: var(--fr-docs-brand-soft, #fff0f5);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.ld-hk-tr-focus {
  animation: ld-hk-s2-tr 9.6s ease-out infinite;
}

.ld-hk-ptr {
  right: 18px;
  top: 12px;
  animation: ld-hk-s2-ptr 9.6s ease-in-out infinite;
}

.ld-hk-crop-wrap {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
  align-items: center;
}

.ld-hk-diagram {
  position: relative;
  padding: 16px;
  border-radius: 9px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ld-hk-diagram small {
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-hk-diagram strong {
  font-size: 13.5px;
  color: var(--fr-docs-ink, #172033);
}

.ld-hk-marquee {
  position: absolute;
  top: 6px;
  left: 6px;
  border: 2px dashed var(--fr-docs-brand, #ef4776);
  background: rgba(239, 71, 118, 0.08);
  border-radius: 7px;
  animation: ld-hk-s3-marquee 9.6s ease-out infinite;
}

.ld-hk-cross {
  top: 6px;
  left: 6px;
  animation: ld-hk-s3-cross 9.6s ease-out infinite;
}

.ld-hk-result {
  padding: 14px 16px;
  border-radius: 9px;
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  background: var(--fr-docs-surface, #ffffff);
  box-shadow: var(--fr-docs-shadow-md, 0 6px 18px rgba(22, 27, 38, 0.08));
  display: flex;
  flex-direction: column;
  gap: 4px;
  animation: ld-hk-s3-res 9.6s ease-out infinite;
}

.ld-hk-result small {
  font-size: 10px;
  font-weight: 700;
  color: var(--vp-c-brand-1, #d4235a);
}

.ld-hk-result strong {
  font-size: 13.5px;
  color: var(--fr-docs-ink, #172033);
}

@keyframes ld-hk-chip-1 {
  0%, 31% { background: var(--fr-docs-brand-soft, #fff0f5); border-color: var(--fr-docs-brand-border, #f3cdd9); color: var(--vp-c-brand-1, #d4235a); }
  34%, 100% { background: transparent; border-color: transparent; color: var(--fr-docs-muted, #5d6678); }
}

@keyframes ld-hk-chip-2 {
  0%, 32%, 67%, 100% { background: transparent; border-color: transparent; color: var(--fr-docs-muted, #5d6678); }
  35%, 64% { background: var(--fr-docs-brand-soft, #fff0f5); border-color: var(--fr-docs-brand-border, #f3cdd9); color: var(--vp-c-brand-1, #d4235a); }
}

@keyframes ld-hk-chip-3 {
  0%, 65% { background: transparent; border-color: transparent; color: var(--fr-docs-muted, #5d6678); }
  68%, 97% { background: var(--fr-docs-brand-soft, #fff0f5); border-color: var(--fr-docs-brand-border, #f3cdd9); color: var(--vp-c-brand-1, #d4235a); }
  100% { background: transparent; border-color: transparent; color: var(--fr-docs-muted, #5d6678); }
}

@keyframes ld-hk-press-1 {
  0%, 2%, 12%, 100% { transform: translateY(0); border-bottom-width: 3px; border-color: var(--fr-docs-line-strong, #d2d7e2); background: var(--fr-docs-surface, #ffffff); color: var(--fr-docs-ink, #172033); }
  5%, 9% { transform: translateY(2px); border-bottom-width: 1px; border-color: var(--fr-docs-brand, #ef4776); background: var(--fr-docs-brand-soft, #fff0f5); color: var(--vp-c-brand-1, #d4235a); }
}

@keyframes ld-hk-press-2 {
  0%, 35%, 45%, 100% { transform: translateY(0); border-bottom-width: 3px; border-color: var(--fr-docs-line-strong, #d2d7e2); background: var(--fr-docs-surface, #ffffff); color: var(--fr-docs-ink, #172033); }
  38%, 42% { transform: translateY(2px); border-bottom-width: 1px; border-color: var(--fr-docs-brand, #ef4776); background: var(--fr-docs-brand-soft, #fff0f5); color: var(--vp-c-brand-1, #d4235a); }
}

@keyframes ld-hk-press-3 {
  0%, 68%, 78%, 100% { transform: translateY(0); border-bottom-width: 3px; border-color: var(--fr-docs-line-strong, #d2d7e2); background: var(--fr-docs-surface, #ffffff); color: var(--fr-docs-ink, #172033); }
  71%, 75% { transform: translateY(2px); border-bottom-width: 1px; border-color: var(--fr-docs-brand, #ef4776); background: var(--fr-docs-brand-soft, #fff0f5); color: var(--vp-c-brand-1, #d4235a); }
}

@keyframes ld-hk-scene-1 {
  0%, 30% { opacity: 1; pointer-events: auto; }
  34%, 97% { opacity: 0; pointer-events: none; }
  100% { opacity: 1; }
}

@keyframes ld-hk-scene-2 {
  0%, 32%, 67%, 100% { opacity: 0; pointer-events: none; }
  35%, 63% { opacity: 1; pointer-events: auto; }
}

@keyframes ld-hk-scene-3 {
  0%, 65% { opacity: 0; pointer-events: none; }
  68%, 96% { opacity: 1; pointer-events: auto; }
  100% { opacity: 0; }
}

@keyframes ld-hk-s1-tr {
  0%, 7% { grid-template-rows: 0fr; opacity: 0; }
  14%, 30% { grid-template-rows: 1fr; opacity: 1; }
  34%, 100% { grid-template-rows: 0fr; opacity: 0; }
}

@keyframes ld-hk-s2-tr {
  0%, 40% { grid-template-rows: 0fr; opacity: 0; }
  47%, 63% { grid-template-rows: 1fr; opacity: 1; }
  67%, 100% { grid-template-rows: 0fr; opacity: 0; }
}

@keyframes ld-hk-s2-ptr {
  0%, 33% { opacity: 0; transform: translate(16px, -16px); }
  39%, 62% { opacity: 1; transform: translate(0, 0); }
  66%, 100% { opacity: 0; }
}

@keyframes ld-hk-s3-marquee {
  0%, 72% { opacity: 0; width: 0; height: 0; }
  74% { opacity: 1; width: 0; height: 0; }
  82%, 96% { opacity: 1; width: calc(100% - 12px); height: calc(100% - 12px); }
  100% { opacity: 0; }
}

@keyframes ld-hk-s3-cross {
  0%, 72% { opacity: 0; left: 6px; top: 6px; }
  74% { opacity: 1; left: 6px; top: 6px; }
  82% { opacity: 1; left: calc(100% - 6px); top: calc(100% - 6px); }
  86%, 100% { opacity: 0; left: calc(100% - 6px); top: calc(100% - 6px); }
}

@keyframes ld-hk-s3-res {
  0%, 81% { opacity: 0; transform: translateX(-6px); }
  86%, 96% { opacity: 1; transform: translateX(0); }
  100% { opacity: 0; }
}

@container (max-width: 560px) {
  .ld-hk-crop-wrap {
    grid-template-columns: 1fr;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ld-hk-c1,
  .ld-hk-c2,
  .ld-hk-c3,
  .ld-hk-k1,
  .ld-hk-k2,
  .ld-hk-k3,
  .ld-hk-s1,
  .ld-hk-s2,
  .ld-hk-s3,
  .ld-hk-tr-1,
  .ld-hk-tr-2,
  .ld-hk-tr-focus,
  .ld-hk-marquee,
  .ld-hk-result {
    animation: none !important;
  }

  .ld-hk-c1 { background: var(--fr-docs-brand-soft, #fff0f5); border-color: var(--fr-docs-brand-border, #f3cdd9); color: var(--vp-c-brand-1, #d4235a); }
  .ld-hk-s1 { opacity: 1; }
  .ld-hk-s2, .ld-hk-s3 { opacity: 0; }
  .ld-hk-tr-1, .ld-hk-tr-2 { grid-template-rows: 1fr; opacity: 1; }
}
</style>
