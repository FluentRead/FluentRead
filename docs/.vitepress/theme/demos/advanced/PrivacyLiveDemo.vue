<script setup lang="ts">
import './advanced-shared.css'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="adv-shell">
    <div class="adv-frame adv-priv">
      <div class="adv-priv-zones">
        <!-- Zone 1：本机原地脱敏 -->
        <div class="adv-priv-zone adv-pz-1">
          <span class="adv-pz-head">{{ t('1. 本机浏览器', '1. Local browser') }}</span>
          <p class="adv-pz-text">
            {{ t('Contact ', '请联系 ') }}
            <span class="adv-token-swap">
              <mark class="adv-tk-raw">alice@acme.test</mark>
              <mark class="adv-tk-mask">__FRP_a9x_0__</mark>
            </span>
            {{ t(' & verify ', ' 并核对 ') }}
            <span class="adv-token-swap">
              <mark class="adv-tk-raw">sk-9821</mark>
              <mark class="adv-tk-mask">__FRP_a9x_1__</mark>
            </span>
          </p>
          <small class="adv-pz-note">{{ t('敏感字段原地替换', 'Masked in-place') }}</small>
        </div>

        <div class="adv-priv-boundary adv-pb-1" aria-hidden="true">
          <i></i>
        </div>

        <!-- Zone 2：云端仅见占位符 -->
        <div class="adv-priv-zone adv-pz-2">
          <span class="adv-pz-head adv-pz-head-cloud">{{ t('2. 发往云端', '2. Sent to cloud') }}</span>
          <p class="adv-pz-text">
            {{ t('Contact ', '请联系 ') }}
            <mark class="adv-tk-cloud">__FRP_a9x_0__</mark>
            {{ t(' & verify ', ' 并核对 ') }}
            <mark class="adv-tk-cloud">__FRP_a9x_1__</mark>
          </p>
          <small class="adv-pz-note adv-pz-note-cloud">{{ t('云端仅见占位符 · 0 泄露', 'Tokens only · 0 raw secrets') }}</small>
        </div>

        <div class="adv-priv-boundary adv-pb-2" aria-hidden="true">
          <i></i>
        </div>

        <!-- Zone 3：本机还原 -->
        <div class="adv-priv-zone adv-pz-3">
          <span class="adv-pz-head adv-pz-head-ok">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6l7-3z" />
              <path d="M9 12l2 2 4-4" />
            </svg>
            {{ t('3. 本机还原', '3. Restored locally') }}
          </span>
          <p class="adv-pz-text">
            {{ t('请联系 ', 'Contact ') }}<mark class="adv-tk-ok">alice@acme.test</mark>{{ t(' 并核对 ', ' & verify ') }}<mark class="adv-tk-ok">sk-9821</mark>
          </p>
          <small class="adv-pz-note adv-pz-note-ok">{{ t('译回后自动还原原文', 'Restored after translation') }}</small>
        </div>
      </div>
    </div>

    <!-- 10. site-rules-live：箭头依次点击 3 个域名规则开关，第 3 行「禁用扩展」也准确切换为开启（琥珀禁用态） -->
  </div>
</template>

<style scoped>
/* ==========================================================================
   9. privacy-live (3-Zone Directional Boundary)
   ========================================================================== */
.adv-priv-zones {
  display: grid;
  grid-template-columns: 1fr 22px 1fr 22px 1fr;
  align-items: stretch;
  gap: 0;
  padding: 15px 14px;
}
.adv-priv-zone {
  padding: 11px 11px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.adv-pz-2 {
  border-style: dashed;
  border-color: var(--fr-docs-info-border, #cfe0f5);
  background: var(--fr-docs-surface, #ffffff);
  animation: adv-pz2 9.2s ease-in-out infinite;
}
.adv-pz-3 {
  animation: adv-pz3 9.2s ease-in-out infinite;
}
.adv-pz-head {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--fr-docs-ink, #172033);
}
.adv-pz-head-cloud {
  color: var(--fr-docs-info, #2563a6);
}
.adv-pz-head-ok {
  color: var(--fr-docs-success, #147e5c);
}
.adv-pz-head-ok svg {
  width: 13px;
  height: 13px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.adv-pz-text {
  font-size: 11.5px;
  line-height: 1.65;
  color: var(--fr-docs-ink, #172033);
}
.adv-token-swap {
  display: inline-grid;
  vertical-align: baseline;
}
.adv-tk-raw,
.adv-tk-mask {
  grid-area: 1 / 1;
  padding: 0 5px;
  border-radius: 4px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  font-weight: 700;
}
.adv-tk-raw {
  background: var(--fr-docs-warning-soft, #fff6e2);
  color: var(--fr-docs-warning, #8f5f16);
  border: 1px solid var(--fr-docs-warning-border, #f0dbb4);
  animation: adv-tk-raw 9.2s ease-in-out infinite;
}
.adv-tk-mask {
  background: var(--fr-docs-info-soft, #edf4ff);
  color: var(--fr-docs-info, #2563a6);
  border: 1px solid var(--fr-docs-info-border, #cfe0f5);
  opacity: 0;
  animation: adv-tk-mask 9.2s ease-in-out infinite;
}
.adv-tk-cloud {
  display: inline-block;
  padding: 0 4px;
  border-radius: 4px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  font-weight: 700;
  background: var(--fr-docs-info-soft, #edf4ff);
  color: var(--fr-docs-info, #2563a6);
}
.adv-tk-ok {
  display: inline-block;
  padding: 0 4px;
  border-radius: 4px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  font-weight: 700;
  background: var(--fr-docs-success-soft, #eaf7f3);
  color: var(--fr-docs-success, #147e5c);
}
.adv-pz-note {
  margin-top: auto;
  font-size: 10px;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-pz-note-cloud {
  color: var(--fr-docs-info, #2563a6);
}
.adv-pz-note-ok {
  color: var(--fr-docs-success, #147e5c);
}
.adv-priv-boundary {
  position: relative;
  display: grid;
  place-items: center;
}
.adv-priv-boundary::before {
  content: '';
  width: 100%;
  height: 2px;
  border-top: 2px dashed var(--fr-docs-line-strong, #d2d7e2);
}
.adv-priv-boundary i {
  position: absolute;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--fr-docs-info, #2563a6);
  opacity: 0;
}
.adv-pb-1 i {
  animation: adv-pb1 9.2s ease-in-out infinite;
}
.adv-pb-2 i {
  background: var(--fr-docs-success, #147e5c);
  animation: adv-pb2 9.2s ease-in-out infinite;
}

@keyframes adv-tk-raw {
  0%, 15%, 94%, 100% { opacity: 1; transform: none; }
  21%, 88% { opacity: 0; transform: translateY(-4px) scale(0.95); }
}
@keyframes adv-tk-mask {
  0%, 17%, 94%, 100% { opacity: 0; transform: translateY(4px) scale(0.95); }
  23%, 88% { opacity: 1; transform: none; }
}
@keyframes adv-pb1 {
  0%, 28% { opacity: 0; transform: translateX(-9px); }
  33% { opacity: 1; }
  41% { opacity: 1; transform: translateX(9px); }
  45%, 100% { opacity: 0; transform: translateX(11px); }
}
@keyframes adv-pz2 {
  0%, 34% { opacity: 0.4; }
  42%, 88% { opacity: 1; }
  94%, 100% { opacity: 0.4; }
}
@keyframes adv-pb2 {
  0%, 54% { opacity: 0; transform: translateX(-9px); }
  59% { opacity: 1; }
  67% { opacity: 1; transform: translateX(9px); }
  71%, 100% { opacity: 0; transform: translateX(11px); }
}
@keyframes adv-pz3 {
  0%, 60% { opacity: 0.35; border-color: var(--fr-docs-line, #e7eaf1); }
  68%, 88% { opacity: 1; border-color: var(--fr-docs-success-border, #c7e6e0); }
  94%, 100% { opacity: 0.35; }
}

:global(.dark) .adv-priv-zone {
  background: var(--fr-docs-surface-soft, #232833);
}

@container (max-width: 560px) {
  .adv-priv-zones {
    grid-template-columns: 1fr;
    gap: 8px;
  }
  .adv-priv-boundary {
    height: 16px;
  }
  .adv-priv-boundary::before {
    width: 2px;
    height: 100%;
    border-top: 0;
    border-left: 2px dashed var(--fr-docs-line-strong, #d2d7e2);
  }
}

@media (prefers-reduced-motion: reduce) {
  .adv-priv-boundary i {
    display: none !important;
  }
  .adv-tk-raw {
    opacity: 0 !important;
  }
  .adv-tk-mask,
  .adv-pz-2,
  .adv-pz-3 {
    opacity: 1 !important;
    transform: none !important;
  }
}
</style>
