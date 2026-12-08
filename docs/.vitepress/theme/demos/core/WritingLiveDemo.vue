<script setup lang="ts">
import { withBase } from 'vitepress'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="ld-frame ld-write">
    <div class="ld-write-grid">
      <div class="ld-write-editor">
        <div class="ld-write-bar">
          <span>Gmail · GitHub · Slack</span>
          <small class="ld-write-safe">{{ t('发送按钮保持未触发', 'Send stays untouched') }}</small>
        </div>
        <div class="ld-write-body">
          <p class="ld-write-draft-out">
            Thank you for the clear feedback. We will update the docs and share the preview tomorrow.
          </p>
          <span class="ld-write-empty">{{ t('等待插入润色后的回复…', 'Ready to insert polished reply…') }}</span>
        </div>
        <div class="ld-write-foot">
          <span class="ld-send-btn">{{ t('发送', 'Send') }}</span>
          <span class="ld-write-trigger">
            <img :src="withBase('/brand-icon.webp')" width="14" height="14" alt="" />
            <span>{{ t('写作助手', 'Writing assistant') }}</span>
            <span class="ld-ripple ld-write-ripple-1"></span>
          </span>
        </div>
      </div>

      <div class="ld-write-panel">
        <div class="ld-write-panel-head">
          <small>{{ t('AI 起草 · 礼貌专业', 'AI draft · Polite & concise') }}</small>
        </div>
        <div class="ld-write-lines">
          <span class="ld-wline ld-wl-1">Thank you for the clear feedback.</span>
          <span class="ld-wline ld-wl-2">We will update the docs and share</span>
          <span class="ld-wline ld-wl-3">the preview tomorrow morning.</span>
        </div>
        <span class="ld-insert-pill">
          <span>{{ t('插入回复', 'Insert reply') }}</span>
          <span class="ld-ripple ld-write-ripple-2"></span>
        </span>
      </div>

      <span class="ld-ptr ld-ptr-arrow ld-write-ptr" aria-hidden="true">
        <svg viewBox="0 0 20 22">
          <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
        </svg>
      </span>
    </div>
  </div>

  <!-- 11. highlight-live: Tactile Alt+H press -> horizontal reading sweep -> 3 key concepts highlight cleanly (padding: 1px 0) + local badge lights up -->
</template>

<style scoped>
/* ==========================================================================
   10. writing-live (8.2s cycle) — Click 写作助手 -> panel opens & streams line-by-line -> click 插入回复 -> drops in
   ========================================================================== */
.ld-write-grid {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1.08fr) minmax(0, 0.92fr);
  gap: 14px;
  padding: 16px;
  background: var(--fr-docs-canvas, #f6f7fa);
}

.ld-write-editor {
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  border-radius: 10px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 10px;
  min-height: 158px;
}

.ld-write-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--fr-docs-muted, #5d6678);
  padding-bottom: 6px;
  border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
}

.ld-write-safe {
  font-size: 10px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-write-body {
  display: grid;
  align-items: start;
  min-height: 60px;
}

.ld-write-draft-out,
.ld-write-empty {
  grid-area: 1 / 1;
  font-size: 12.5px;
  line-height: 1.55;
}

.ld-write-empty {
  color: var(--fr-docs-muted, #5d6678);
  animation: ld-write-empty-fade 8.2s ease-in-out infinite;
}

.ld-write-draft-out {
  color: var(--fr-docs-ink, #172033);
  animation: ld-write-out-in 8.2s ease-in-out infinite;
}

.ld-write-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ld-write-trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 7px;
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  background: var(--fr-docs-brand-soft, #fff0f5);
  color: var(--vp-c-brand-1, #d4235a);
  font-size: 11px;
  font-weight: 600;
}

.ld-write-ripple-1 {
  left: 50%;
  top: 50%;
  animation: ld-write-rip-1 8.2s ease-out infinite;
}

.ld-write-panel {
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  border-radius: 10px;
  padding: 12px 14px;
  box-shadow: var(--fr-docs-shadow-md, 0 8px 24px rgba(22, 27, 38, 0.08));
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 10px;
  min-height: 158px;
  animation: ld-write-panel-open 8.2s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-write-panel-head small {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--vp-c-brand-1, #d4235a);
}

.ld-write-lines {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--fr-docs-ink, #172033);
}

.ld-wline {
  display: block;
  white-space: nowrap;
  overflow: hidden;
}

.ld-wl-1 { animation: ld-wline-1 8.2s ease-out infinite; }
.ld-wl-2 { animation: ld-wline-2 8.2s ease-out infinite; }
.ld-wl-3 { animation: ld-wline-3 8.2s ease-out infinite; }

.ld-insert-pill {
  position: relative;
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  padding: 5px 12px;
  border-radius: 7px;
  background: var(--fr-docs-brand-action, #eb3a70);
  color: #ffffff;
  font-size: 11px;
  font-weight: 700;
  animation: ld-insert-press 8.2s ease-in-out infinite;
}

.ld-write-ripple-2 {
  left: 50%;
  top: 50%;
  animation: ld-write-rip-2 8.2s ease-out infinite;
}

.ld-write-ptr {
  top: 0;
  left: 0;
  animation: ld-write-ptr-move 8.2s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

@keyframes ld-write-ptr-move {
  0%, 7% { opacity: 0; left: 26%; top: 70%; transform: scale(1); }
  14% { opacity: 1; left: 42%; top: 76%; transform: scale(1); }
  17% { opacity: 1; left: 42%; top: 78%; transform: scale(0.9); }
  21%, 48% { opacity: 1; left: 42%; top: 76%; transform: scale(1); }
  57% { opacity: 1; left: 66%; top: 76%; transform: scale(1); }
  60% { opacity: 1; left: 66%; top: 78%; transform: scale(0.9); }
  64%, 74% { opacity: 1; left: 66%; top: 76%; transform: scale(1); }
  82%, 100% { opacity: 0; left: 74%; top: 88%; transform: scale(1); }
}

@keyframes ld-write-rip-1 {
  0%, 15% { opacity: 0; transform: scale(0.3); }
  18% { opacity: 0.95; transform: scale(0.85); }
  27%, 100% { opacity: 0; transform: scale(1.7); }
}

@keyframes ld-write-rip-2 {
  0%, 58% { opacity: 0; transform: scale(0.3); }
  61% { opacity: 0.95; transform: scale(0.85); }
  70%, 100% { opacity: 0; transform: scale(1.7); }
}

@keyframes ld-write-panel-open {
  0%, 18% { opacity: 0; transform: translateX(10px) scale(0.97); }
  25%, 90% { opacity: 1; transform: translateX(0) scale(1); }
  96%, 100% { opacity: 0; transform: translateX(8px) scale(0.97); }
}

@keyframes ld-wline-1 {
  0%, 24% { clip-path: inset(0 100% 0 0); opacity: 0; }
  34%, 90% { clip-path: inset(0 0 0 0); opacity: 1; }
  96%, 100% { clip-path: inset(0 100% 0 0); opacity: 0; }
}

@keyframes ld-wline-2 {
  0%, 33% { clip-path: inset(0 100% 0 0); opacity: 0; }
  43%, 90% { clip-path: inset(0 0 0 0); opacity: 1; }
  96%, 100% { clip-path: inset(0 100% 0 0); opacity: 0; }
}

@keyframes ld-wline-3 {
  0%, 42% { clip-path: inset(0 100% 0 0); opacity: 0; }
  51%, 90% { clip-path: inset(0 0 0 0); opacity: 1; }
  96%, 100% { clip-path: inset(0 100% 0 0); opacity: 0; }
}

@keyframes ld-insert-press {
  0%, 58%, 64%, 100% { transform: scale(1); }
  60% { transform: scale(0.95); }
}

@keyframes ld-write-empty-fade {
  0%, 60% { opacity: 1; }
  65%, 90% { opacity: 0; }
  96%, 100% { opacity: 1; }
}

@keyframes ld-write-out-in {
  0%, 61% { opacity: 0; transform: translateY(4px); }
  67%, 90% { opacity: 1; transform: translateY(0); }
  96%, 100% { opacity: 0; transform: translateY(4px); }
}

@container (max-width: 560px) {
  .ld-write-grid {
    grid-template-columns: 1fr;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ld-write-empty,
  .ld-write-draft-out,
  .ld-write-panel,
  .ld-wl-1,
  .ld-wl-2,
  .ld-wl-3,
  .ld-insert-pill {
    animation: none !important;
  }

  .ld-write-empty { opacity: 0; }
  .ld-write-draft-out, .ld-write-panel { opacity: 1; transform: none; }
  .ld-wl-1, .ld-wl-2, .ld-wl-3 { clip-path: inset(0 0 0 0); opacity: 1; }
}
</style>
