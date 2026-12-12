<script setup lang="ts">
const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="ld-frame ld-video">
    <div class="ld-video-screen">
      <div class="ld-video-glow" aria-hidden="true"></div>

      <div class="ld-video-top">
        <span class="ld-video-sites">YouTube · Bilibili · X · Meet · Teams · Zoom</span>
        <div class="ld-video-controls">
          <span class="ld-keycap-group ld-video-hotkey" aria-hidden="true">
            <kbd class="ld-keycap ld-vid-k1">Alt</kbd>
            <span class="ld-keycap-plus">+</span>
            <kbd class="ld-keycap ld-vid-k2">M</kbd>
          </span>
          <span class="ld-video-pill">
            <span class="ld-vid-mode-a">{{ t('双语', 'Bilingual') }}</span>
            <span class="ld-vid-mode-b">{{ t('仅原文', 'Original') }}</span>
          </span>
        </div>
      </div>

      <div class="ld-video-mid" aria-hidden="true">
        <span class="ld-video-wave">
          <i></i><i></i><i></i><i></i><i></i>
        </span>
      </div>

      <div class="ld-video-subs-slot ld-lock">
        <div class="ld-sizer ld-video-subs" aria-hidden="true">
          <p class="ld-sub-orig">
            {{ t('When language gets out of the way, ideas travel faster.', '言葉の壁が消えると、思考はもっと速く届く。') }}
          </p>
          <p class="ld-sub-tr-static">
            {{ t('当语言不再成为障碍，思想传播得更快。', 'When language barriers fade, ideas travel faster.') }}
          </p>
        </div>
        <div class="ld-live ld-video-subs">
          <p class="ld-sub-orig">
            {{ t('When language gets out of the way, ideas travel faster.', '言葉の壁が消えると、思考はもっと速く届く。') }}
          </p>
          <div class="ld-sub-tr-wrap">
            <p class="ld-sub-tr ld-collapse-inner">
              {{ t('当语言不再成为障碍，思想传播得更快。', 'When language barriers fade, ideas travel faster.') }}
            </p>
          </div>
        </div>
      </div>

      <div class="ld-video-bar" aria-hidden="true">
        <span class="ld-vplay">▶</span>
        <div class="ld-vtrack"><i></i></div>
        <span class="ld-vcc">CC</span>
      </div>
    </div>
  </div>

  <!-- 10. writing-live: Arrow clicks 写作助手 -> panel opens & reveals draft line-by-line -> arrow clicks 插入回复 -> drops into compose box -->
</template>

<style scoped>
/* ==========================================================================
   9. video-live (8.4s cycle) — Dark stage + timeline + wave + Alt+M toggles Bilingual <-> Original
   ========================================================================== */
.ld-video-screen {
  position: relative;
  min-height: 204px;
  padding: 14px 18px 14px;
  background: linear-gradient(155deg, #131826 0%, #1d2233 58%, #261b29 100%);
  color: #f3f5fa;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 12px;
  overflow: hidden;
}

.ld-video-glow {
  position: absolute;
  width: 240px;
  height: 140px;
  right: -40px;
  top: -30px;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(239, 71, 118, 0.24), transparent 70%);
  pointer-events: none;
}

.ld-video-top {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.ld-video-sites {
  font-size: 11px;
  color: rgba(241, 243, 247, 0.72);
}

.ld-video-controls {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.ld-video-hotkey .ld-keycap {
  background: rgba(255, 255, 255, 0.12);
  border-color: rgba(255, 255, 255, 0.28);
  color: #ffffff;
  box-shadow: none;
}

.ld-video-hotkey .ld-keycap-plus {
  color: rgba(255, 255, 255, 0.7);
}

.ld-vid-k1,
.ld-vid-k2 {
  animation: ld-vid-key-press 8.4s ease-in-out infinite;
}

.ld-video-pill {
  display: grid;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid rgba(255, 133, 171, 0.45);
  background: rgba(239, 71, 118, 0.22);
  color: #ffd3e1;
  font-size: 10.5px;
  font-weight: 700;
  animation: ld-vid-pill-state 8.4s ease-in-out infinite;
}

.ld-vid-mode-a,
.ld-vid-mode-b {
  grid-area: 1 / 1;
  text-align: center;
  white-space: nowrap;
}

.ld-vid-mode-a { animation: ld-vid-mode-a 8.4s ease-in-out infinite; }
.ld-vid-mode-b { animation: ld-vid-mode-b 8.4s ease-in-out infinite; }

.ld-video-mid {
  position: relative;
  z-index: 2;
  display: flex;
  justify-content: center;
  align-items: center;
  height: 22px;
}

.ld-video-wave {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 18px;
}

.ld-video-wave i {
  width: 3px;
  height: 7px;
  border-radius: 99px;
  background: rgba(255, 133, 171, 0.65);
  animation: ld-wave-bar 1.2s ease-in-out infinite;
}

.ld-video-wave i:nth-child(2) { animation-delay: 0.15s; height: 12px; }
.ld-video-wave i:nth-child(3) { animation-delay: 0.3s; height: 15px; }
.ld-video-wave i:nth-child(4) { animation-delay: 0.45s; height: 10px; }
.ld-video-wave i:nth-child(5) { animation-delay: 0.6s; height: 6px; }

.ld-video-subs-slot {
  position: relative;
  z-index: 2;
  width: 100%;
  display: flex;
  justify-content: center;
}

.ld-video-subs-slot > .ld-live {
  inset: auto auto 0 50%;
  transform: translateX(-50%);
  width: max-content;
  max-width: 92%;
}

.ld-video-subs {
  text-align: center;
  padding: 9px 16px;
  border-radius: 9px;
  background: rgba(11, 14, 22, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.1);
  max-width: 92%;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.ld-sub-orig {
  font-size: 13.5px;
  font-weight: 600;
  color: #ffffff;
  line-height: 1.45;
}

.ld-sub-tr-static {
  font-size: 13px;
  color: #ff9abb;
  line-height: 1.45;
  margin-top: 2px;
}

.ld-sub-tr-wrap {
  display: grid;
  grid-template-rows: 1fr;
  animation: ld-sub-tr-toggle 8.4s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-sub-tr {
  font-size: 13px;
  color: #ff9abb;
  line-height: 1.45;
}

.ld-video-bar {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 10px;
  color: rgba(255, 255, 255, 0.8);
}

.ld-vtrack {
  flex: 1;
  height: 4px;
  border-radius: 99px;
  background: rgba(255, 255, 255, 0.18);
  overflow: hidden;
}

.ld-vtrack i {
  display: block;
  height: 100%;
  background: var(--fr-docs-brand, #ef4776);
  animation: ld-vprogress 8.4s linear infinite;
}

.ld-vcc {
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid rgba(255, 255, 255, 0.3);
  font-weight: 700;
}

@keyframes ld-vid-key-press {
  0%, 40%, 51%, 76%, 87%, 100% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: rgba(255, 255, 255, 0.12);
    border-color: rgba(255, 255, 255, 0.28);
  }
  44%, 48%, 80%, 84% {
    transform: translateY(2px);
    border-bottom-width: 1px;
    background: rgba(239, 71, 118, 0.36);
    border-color: #ff85ab;
  }
}

@keyframes ld-vid-pill-state {
  0%, 45% {
    border-color: rgba(255, 133, 171, 0.45);
    background: rgba(239, 71, 118, 0.22);
    color: #ffd3e1;
  }
  49%, 80% {
    border-color: rgba(255, 255, 255, 0.28);
    background: rgba(255, 255, 255, 0.12);
    color: #ffffff;
  }
  84%, 100% {
    border-color: rgba(255, 133, 171, 0.45);
    background: rgba(239, 71, 118, 0.22);
    color: #ffd3e1;
  }
}

@keyframes ld-vid-mode-a {
  0%, 45% { opacity: 1; }
  49%, 80% { opacity: 0; }
  84%, 100% { opacity: 1; }
}

@keyframes ld-vid-mode-b {
  0%, 45% { opacity: 0; }
  49%, 80% { opacity: 1; }
  84%, 100% { opacity: 0; }
}

@keyframes ld-sub-tr-toggle {
  0%, 45% { grid-template-rows: 1fr; opacity: 1; margin-top: 2px; }
  51%, 79% { grid-template-rows: 0fr; opacity: 0; margin-top: 0; }
  85%, 100% { grid-template-rows: 1fr; opacity: 1; margin-top: 2px; }
}

@keyframes ld-vprogress {
  0% { width: 12%; }
  100% { width: 92%; }
}

@media (prefers-reduced-motion: reduce) {
  .ld-vid-k1,
  .ld-vid-k2,
  .ld-video-pill,
  .ld-vid-mode-a,
  .ld-vid-mode-b,
  .ld-video-wave i,
  .ld-sub-tr-wrap,
  .ld-vtrack i {
    animation: none !important;
  }

  .ld-vid-mode-a { opacity: 1; }
  .ld-vid-mode-b { opacity: 0; }
  .ld-sub-tr-wrap { grid-template-rows: 1fr; opacity: 1; margin-top: 2px; }
  .ld-vtrack i { width: 58%; }
}
</style>
