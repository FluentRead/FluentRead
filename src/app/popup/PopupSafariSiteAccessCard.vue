<!--
 @file src/app/popup/PopupSafariSiteAccessCard.vue
 文件职责：承载 Safari 扩展在当前站点缺少主文档访问权限时按需渲染的站点授权引导卡片，避免非 Safari 浏览器与正常网页冷启动加载该模板。
 主要内容：依据父级传入的站点来源模式、主机名、授权反馈状态与忙碌态展示授权指引、已授权刷新入口、拒绝提示或隐藏 URL 指引；授权按钮直接透传父级同步点击回调以保留 Safari WebKit 用户激活手势。
 模块边界：纯 app/popup 条件展示子组件，不直接调用 browser.permissions API、不读取标签页状态，也不管理授权生命周期世代号。
-->
<template>
  <div
    class="safari-site-access-card"
    :class="{ 'is-granted': feedback === 'granted' }"
    data-testid="safari-site-access"
    data-i18n-ignore
    role="status"
  >
    <strong>{{ t('safari.permissions.siteTitle') }}</strong>
    <p data-testid="safari-site-access-message">
      <template v-if="originPattern">
        <template v-if="feedback === 'granted'">{{ t('safari.permissions.siteGranted', {host: originHost}) }}</template>
        <template v-else-if="feedback === 'denied'">{{ t('safari.permissions.accessDenied') }}</template>
        <template v-else>{{ t('safari.permissions.sitePromptKnown', {host: originHost}) }}</template>
      </template>
      <template v-else>{{ t('safari.permissions.sitePromptRedacted') }}</template>
    </p>
    <div class="safari-site-access-actions">
      <button
        v-if="originPattern && feedback !== 'granted'"
        class="safari-site-access-primary"
        type="button"
        data-testid="safari-site-allow"
        :disabled="busy"
        :onClick="onAllow"
      >{{ busy ? t('safari.permissions.granting') : t('safari.permissions.allowThisSite') }}</button>
      <button
        v-if="originPattern && feedback === 'granted'"
        class="safari-site-access-primary"
        type="button"
        data-testid="safari-site-refresh"
        :onClick="onRefresh"
      >{{ t('diagnostics.action.refresh') }}</button>
      <button
        class="safari-site-access-dismiss"
        type="button"
        data-testid="safari-site-dismiss"
        :onClick="onDismiss"
      >{{ t('safari.permissions.dismiss') }}</button>
    </div>
  </div>
</template>

<script lang="ts" setup>
import {useUiI18n} from '@/src/ui/i18n';

defineProps<{
  originPattern: string | null;
  originHost: string;
  feedback: '' | 'granted' | 'denied';
  busy: boolean;
  onAllow: () => Promise<void> | void;
  onRefresh: () => Promise<void> | void;
  onDismiss: () => Promise<void> | void;
}>();

const {t} = useUiI18n();
</script>

<style>
.safari-site-access-card {
  display: grid; gap: 6px; margin-top: 8px; padding: 9px 10px;
  border: 1px solid color-mix(in srgb, var(--fr-warning) 30%, var(--line));
  border-radius: var(--fr-control-radius, 8px);
  color: var(--ink); background: var(--fr-warning-soft);
  font-size: var(--fr-text-xs, 11px); line-height: 1.5;
}
.safari-site-access-card.is-granted {
  border-color: color-mix(in srgb, var(--fr-success) 30%, var(--line));
  background: var(--fr-success-soft);
}
.safari-site-access-card strong { font-size: var(--fr-text-sm, 12px); font-weight: 600; color: var(--ink); }
.safari-site-access-card p { margin: 0; color: var(--muted); overflow-wrap: anywhere; }
.safari-site-access-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.safari-site-access-primary {
  min-height: 28px; padding: 4px 10px; border: 1px solid color-mix(in srgb, var(--brand) 38%, var(--line));
  border-radius: var(--fr-radius-xs, 6px); color: var(--brand-strong); background: var(--surface);
  font-size: var(--fr-text-xs, 11px); font-weight: 600; cursor: pointer;
}
.safari-site-access-primary:hover:not(:disabled) { border-color: var(--brand); background: var(--brand-soft); }
.safari-site-access-primary:disabled { opacity: .6; cursor: wait; }
.safari-site-access-dismiss {
  min-height: 28px; padding: 4px 8px; border: 1px solid var(--line);
  border-radius: var(--fr-radius-xs, 6px); color: var(--muted); background: transparent;
  font-size: var(--fr-text-xs, 11px); font-weight: 500; cursor: pointer;
}
.safari-site-access-dismiss:hover { color: var(--ink); background: var(--surface); }
</style>
