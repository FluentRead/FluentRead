<script setup lang="ts">
import './advanced-shared.css'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="adv-shell">
    <div class="adv-frame adv-chrome">
      <div class="adv-bar">
        <span class="adv-dots" aria-hidden="true"><i></i><i></i><i></i></span>
        <span class="adv-url">developer.chrome.com/docs/ai/translator</span>
        <span class="adv-offline-pill">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z" />
          </svg>
          <i class="adv-offline-dot" aria-hidden="true"></i>
          {{ t('离线模式 · 0 KB 上传', 'Offline · 0 KB uploaded') }}
        </span>
      </div>

      <div class="adv-chrome-body">
        <div class="adv-chrome-strip">
          <span class="adv-pack-badge">
            <i class="adv-pack-check" aria-hidden="true">✓</i>
            {{ t('Chrome / Edge 内置语言包', 'Chrome / Edge built-in pack') }}
          </span>
          <span class="adv-chrome-meter">{{ t('本机直接推理 · 无需密钥', 'On-device model · No API key') }}</span>
        </div>

        <div class="adv-para">
          <p class="adv-orig">
            {{
              t(
                'Built-in browser translation processes text directly on your machine with the local language pack.',
                'ブラウザ内蔵の翻訳機能は、ローカル言語パックを使って端末内で直接処理します。'
              )
            }}
          </p>
          <p class="adv-tr adv-ch-tr1">
            {{
              t(
                '浏览器内置翻译直接调用本机语言包在设备端完成翻译。',
                'Built-in browser translation processes text directly on your machine with the local language pack.'
              )
            }}
          </p>
        </div>

        <div class="adv-para">
          <p class="adv-orig">
            {{
              t(
                'Even on a flight or internal network, bilingual reading keeps working without an API key.',
                '機内モードや社内ネットワークでも、API キーなしで二言語表示を続けられます。'
              )
            }}
          </p>
          <p class="adv-tr adv-ch-tr2">
            {{
              t(
                '即便在航班断网或公司内网环境，无需密钥也能流畅对照阅读。',
                'Even on a flight or internal network, bilingual reading keeps working without an API key.'
              )
            }}
          </p>
        </div>
      </div>
    </div>

    <!-- 7. settings-live：1:1 还原 v0.0.44 工具栏弹窗（管当前页）vs 设置中心 4 分组侧栏（管全局） -->
  </div>
</template>

<style scoped>
/* ==========================================================================
   6. chrome-local-live
   ========================================================================== */
.adv-offline-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  white-space: nowrap;
  background: var(--fr-docs-success-soft, #eaf7f3);
  border: 1px solid var(--fr-docs-success-border, #c7e6e0);
  color: var(--fr-docs-success, #147e5c);
  animation: adv-ch-off 7.8s ease-in-out infinite;
}
.adv-offline-pill svg {
  width: 12px;
  height: 12px;
  fill: currentColor;
}
.adv-offline-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--fr-docs-success, #147e5c);
  animation: adv-ch-dot 1.8s ease-in-out infinite;
}
.adv-chrome-body {
  padding: 15px 16px;
}
.adv-chrome-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 11px;
  margin-bottom: 13px;
  border-radius: 8px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  animation: adv-ch-strip 7.8s ease-in-out infinite;
}
.adv-pack-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 700;
  color: var(--fr-docs-ink, #172033);
}
.adv-pack-check {
  display: inline-grid;
  place-items: center;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  font-style: normal;
  font-size: 9.5px;
  background: var(--fr-docs-success, #147e5c);
  color: #ffffff;
  animation: adv-ch-chk 7.8s ease-in-out infinite;
}
.adv-chrome-meter {
  font-size: 11px;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-ch-tr1 {
  animation: adv-ch-tr1 7.8s ease-in-out infinite;
}
.adv-ch-tr2 {
  animation: adv-ch-tr2 7.8s ease-in-out infinite;
}

@keyframes adv-ch-dot {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(1.35); }
}
@keyframes adv-ch-off {
  0%, 14%, 100% { box-shadow: 0 0 0 0 rgba(20, 126, 92, 0); }
  20% { box-shadow: 0 0 0 4px rgba(20, 126, 92, 0.22); }
  30% { box-shadow: 0 0 0 0 rgba(20, 126, 92, 0); }
}
@keyframes adv-ch-strip {
  0%, 16%, 94%, 100% { border-color: var(--fr-docs-line, #e7eaf1); }
  24%, 88% { border-color: var(--fr-docs-success-border, #c7e6e0); }
}
@keyframes adv-ch-chk {
  0%, 17% { opacity: 0.25; transform: scale(0.7); }
  25%, 88% { opacity: 1; transform: scale(1); }
  94%, 100% { opacity: 0.25; transform: scale(0.7); }
}
@keyframes adv-ch-tr1 {
  0%, 28% { opacity: 0; transform: translateY(6px); }
  37%, 88% { opacity: 1; transform: none; }
  94%, 100% { opacity: 0; transform: translateY(4px); }
}
@keyframes adv-ch-tr2 {
  0%, 40% { opacity: 0; transform: translateY(6px); }
  49%, 88% { opacity: 1; transform: none; }
  94%, 100% { opacity: 0; transform: translateY(4px); }
}

@media (prefers-reduced-motion: reduce) {
  .adv-ch-tr1,
  .adv-ch-tr2 {
    opacity: 1 !important;
    transform: none !important;
  }
}
</style>
