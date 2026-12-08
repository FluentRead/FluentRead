<script setup lang="ts">
import { withBase } from 'vitepress'
import './advanced-shared.css'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="adv-shell">
    <div class="adv-frame adv-set">
      <div class="adv-set-grid">
        <!-- 左栏：v0.0.44 真实工具栏弹窗 -->
        <div class="adv-set-pane adv-set-popup">
          <div class="adv-set-pane-head">
            <span class="adv-set-brand">
              <img :src="withBase('/brand-icon.webp')" width="15" height="15" alt="" />
              <strong>{{ t('工具栏弹窗', 'Toolbar popup') }}</strong>
            </span>
            <span class="adv-scope-pill adv-scope-tab">{{ t('管当前页', 'This tab') }}</span>
          </div>

          <div class="adv-mini-popup">
            <div class="adv-mp-lang">
              <span>{{ t('自动检测', 'Auto') }}</span>
              <i aria-hidden="true">→</i>
              <strong>{{ t('简体中文', 'English') }}</strong>
            </div>
            <div class="adv-mp-provider">
              <span>{{ t('翻译服务', 'Service') }}</span>
              <strong>{{ t('免费翻译服务组合', 'Free translation combo') }} ›</strong>
            </div>
            <div class="adv-mp-actions">
              <span class="adv-mp-cta">
                <span class="adv-mp-cta-a">{{ t('翻译（⌥+T）', 'Translate (⌥+T)') }}</span>
                <span class="adv-mp-cta-b">{{ t('还原（⌥+T）', 'Restore (⌥+T)') }}</span>
                <span class="adv-ripple adv-set-r1" aria-hidden="true"></span>
                <span class="adv-ptr adv-set-ptr1" aria-hidden="true">
                  <svg viewBox="0 0 24 24"><path d="M4 3l14 9-6.2 1.4L9 19.5 4 3z" /></svg>
                </span>
              </span>
              <span class="adv-mp-sec">{{ t('局部', 'Section') }}</span>
            </div>
            <div class="adv-mp-meta">
              <span class="adv-mp-rule-pill">{{ t('始终翻译此网站', 'Always translate') }}</span>
              <span class="adv-mp-tools">
                <i>Aa</i>
                <i>⇄</i>
              </span>
            </div>
            <div class="adv-mp-live-note">
              <i aria-hidden="true"></i>
              {{ t('仅影响当前标签页', 'Affects current tab only') }}
            </div>
          </div>
        </div>

        <!-- 右栏：v0.0.44 真实 4 分组设置中心 -->
        <div class="adv-set-pane adv-set-global">
          <div class="adv-set-pane-head">
            <strong>{{ t('设置中心', 'Settings center') }}</strong>
            <span class="adv-scope-pill adv-scope-global">{{ t('管全局', 'Global defaults') }}</span>
          </div>

          <div class="adv-mini-settings">
            <div class="adv-ms-sidebar">
              <div class="adv-ms-group adv-ms-group-active">
                <span class="adv-ms-g-title">{{ t('基础配置', 'Basics') }}</span>
                <span class="adv-ms-sub">{{ t('通用设置 · 翻译服务 · 外观与界面', 'General · Services · Appearance') }}</span>
              </div>
              <div class="adv-ms-group">
                <span class="adv-ms-g-title">{{ t('翻译与交互', 'Translation & Interaction') }}</span>
              </div>
              <div class="adv-ms-group">
                <span class="adv-ms-g-title">{{ t('规则与工具', 'Rules & Tools') }}</span>
              </div>
              <div class="adv-ms-group">
                <span class="adv-ms-g-title">{{ t('系统与数据', 'System and data') }}</span>
              </div>
            </div>

            <div class="adv-ms-detail">
              <div class="adv-ms-row">
                <span>{{ t('默认服务', 'Default') }}</span>
                <strong>{{ t('免费翻译服务组合', 'Free translation combo') }}</strong>
              </div>
              <div class="adv-ms-row">
                <span>{{ t('译文样式', 'Style') }}</span>
                <strong>{{ t('加粗显示', 'Bold') }}</strong>
              </div>
              <div class="adv-ms-row">
                <span>{{ t('目标语言', 'Target') }}</span>
                <strong>{{ t('简体中文', 'English') }}</strong>
              </div>
              <span class="adv-ptr adv-set-ptr2" aria-hidden="true">
                <svg viewBox="0 0 24 24"><path d="M4 3l14 9-6.2 1.4L9 19.5 4 3z" /></svg>
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 8. engines-live：v0.0.44 按功能分流路由 + 线路限流自动切备用线路 -->
  </div>
</template>

<style scoped>
/* ==========================================================================
   7. settings-live (1:1 v0.0.44 Popup vs 4-Group Settings Center)
   ========================================================================== */
.adv-set-grid {
  display: grid;
  grid-template-columns: 0.96fr 1.16fr;
  gap: 12px;
  padding: 14px;
}
.adv-set-pane {
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
}
.adv-set-popup {
  animation: adv-set-left-glow 9s ease-in-out infinite;
}
.adv-set-global {
  animation: adv-set-right-glow 9s ease-in-out infinite;
}
.adv-set-pane-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 10px;
  font-size: 11.5px;
}
.adv-set-brand {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.adv-scope-pill {
  font-size: 10px;
  font-weight: 700;
  padding: 1.5px 7px;
  border-radius: 999px;
}
.adv-scope-tab {
  background: var(--fr-docs-brand-soft, #fff0f5);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  color: var(--vp-c-brand-1, #d4235a);
}
.adv-scope-global {
  background: var(--fr-docs-info-soft, #edf4ff);
  border: 1px solid var(--fr-docs-info-border, #cfe0f5);
  color: var(--fr-docs-info, #2563a6);
}
.adv-mini-popup {
  padding: 10px;
  border-radius: 9px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.adv-mp-lang {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--fr-docs-surface-soft, #f7f8fb);
  font-size: 10.5px;
}
.adv-mp-lang i {
  font-style: normal;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-mp-provider {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 10.5px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
}
.adv-mp-provider span {
  color: var(--fr-docs-muted, #5d6678);
}
.adv-mp-provider strong {
  color: var(--fr-docs-ink, #172033);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.adv-mp-actions {
  display: flex;
  gap: 6px;
}
.adv-mp-cta {
  position: relative;
  flex: 1;
  display: inline-grid;
  place-items: center;
  padding: 6px 8px;
  border-radius: 7px;
  font-size: 11px;
  font-weight: 700;
  color: #ffffff;
  background: var(--fr-docs-brand-action, #eb3a70);
  animation: adv-mp-cta 9s ease-in-out infinite;
}
.adv-mp-cta-a,
.adv-mp-cta-b {
  grid-area: 1 / 1;
  white-space: nowrap;
}
.adv-mp-cta-a {
  animation: adv-mp-cta-a 9s ease-in-out infinite;
}
.adv-mp-cta-b {
  opacity: 0;
  animation: adv-mp-cta-b 9s ease-in-out infinite;
}
.adv-mp-sec {
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid var(--fr-docs-line-strong, #d2d7e2);
  background: var(--fr-docs-surface, #ffffff);
  font-size: 10.5px;
  font-weight: 600;
  color: var(--fr-docs-ink, #172033);
}
.adv-mp-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 10px;
}
.adv-mp-rule-pill {
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--fr-docs-surface-soft, #f7f8fb);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  color: var(--fr-docs-muted, #5d6678);
}
.adv-mp-tools {
  display: inline-flex;
  gap: 4px;
}
.adv-mp-tools i {
  font-style: normal;
  font-weight: 700;
  padding: 1.5px 5px;
  border-radius: 5px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  color: var(--fr-docs-muted, #5d6678);
}
.adv-mp-live-note {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 10px;
  font-weight: 600;
  color: var(--vp-c-brand-1, #d4235a);
  animation: adv-mp-note 9s ease-in-out infinite;
}
.adv-mp-live-note i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--fr-docs-brand, #ef4776);
}
.adv-set-r1 {
  animation: adv-set-r1 9s ease-out infinite;
}
.adv-set-ptr1 {
  left: 50%;
  top: 56%;
  animation: adv-set-ptr1 9s cubic-bezier(0.25, 0.8, 0.25, 1) infinite;
}

.adv-mini-settings {
  display: grid;
  grid-template-columns: 1.05fr 1fr;
  gap: 8px;
}
.adv-ms-sidebar {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.adv-ms-group {
  padding: 5px 7px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: var(--fr-docs-surface, #ffffff);
}
.adv-ms-group-active {
  background: var(--fr-docs-brand-soft, #fff0f5);
  border-color: var(--fr-docs-brand-border, #f3cdd9);
}
.adv-ms-g-title {
  display: block;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--fr-docs-ink, #172033);
}
.adv-ms-group-active .adv-ms-g-title {
  color: var(--vp-c-brand-1, #d4235a);
}
.adv-ms-sub {
  display: block;
  margin-top: 2px;
  font-size: 9.5px;
  line-height: 1.35;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-ms-detail {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.adv-ms-row {
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface, #ffffff);
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.adv-ms-row span {
  font-size: 9.5px;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-ms-row strong {
  font-size: 10.5px;
  color: var(--fr-docs-ink, #172033);
}
.adv-set-ptr2 {
  right: 12px;
  top: 24px;
  animation: adv-set-ptr2 9s cubic-bezier(0.25, 0.8, 0.25, 1) infinite;
}

@keyframes adv-set-ptr1 {
  0%, 7% { opacity: 0; transform: translate(22px, 20px); }
  15%, 19% { opacity: 1; transform: translate(0, 0); }
  21% { opacity: 1; transform: translate(0, 2px) scale(0.9); }
  29%, 100% { opacity: 0; transform: translate(18px, 14px); }
}
@keyframes adv-set-r1 {
  0%, 20% { opacity: 0; transform: scale(0.35); }
  22% { opacity: 0.9; transform: scale(0.8); }
  30%, 100% { opacity: 0; transform: scale(2.1); }
}
@keyframes adv-mp-cta {
  0%, 19%, 25%, 100% { transform: scale(1); }
  21% { transform: scale(0.95); }
}
@keyframes adv-mp-cta-a {
  0%, 23%, 92%, 100% { opacity: 1; }
  26%, 88% { opacity: 0; }
}
@keyframes adv-mp-cta-b {
  0%, 23%, 92%, 100% { opacity: 0; }
  26%, 88% { opacity: 1; }
}
@keyframes adv-mp-note {
  0%, 23% { opacity: 0.35; }
  28%, 50% { opacity: 1; }
  58%, 100% { opacity: 0.55; }
}
@keyframes adv-set-left-glow {
  0%, 14%, 52%, 100% { border-color: var(--fr-docs-line, #e7eaf1); }
  22%, 48% { border-color: var(--fr-docs-brand-border, #f3cdd9); }
}
@keyframes adv-set-right-glow {
  0%, 50%, 92%, 100% { border-color: var(--fr-docs-line, #e7eaf1); }
  58%, 86% { border-color: var(--fr-docs-info-border, #cfe0f5); }
}
@keyframes adv-set-ptr2 {
  0%, 50% { opacity: 0; transform: translate(18px, -10px); }
  58%, 68% { opacity: 1; transform: translate(0, 0); }
  76%, 84% { opacity: 1; transform: translate(-4px, 38px); }
  90%, 100% { opacity: 0; transform: translate(14px, 50px); }
}

:global(.dark) .adv-set-pane {
  background: var(--fr-docs-surface-soft, #232833);
}

@container (max-width: 560px) {
  .adv-set-grid,
  .adv-mini-settings {
    grid-template-columns: 1fr;
  }
}

@media (prefers-reduced-motion: reduce) {
  .adv-mp-cta-b {
    opacity: 0 !important;
  }
  .adv-mp-cta-a {
    opacity: 1 !important;
    transform: none !important;
  }
}
</style>
