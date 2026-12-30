<!--
 @file src/app/sidepanel/SidepanelApp.vue
 文件职责：在原生侧边栏内提供文本翻译入口、共享工作台与设置导航。
 主要内容：按权威配置同步亮暗主题和界面字体，顶部按钮打开设置中的翻译中心，并提供缺少凭据时的定向配置入口；面板内输入与结果由共享翻译中心维护，切换网页不重建会话。
 模块边界：这里只编排公共组件、浏览器导航和页面外观，翻译调用、停止与复制由 translation-center feature 负责；关闭页面由组合根卸载并取消请求。
-->
<template>
  <main class="sidepanel-shell">
    <header class="sidepanel-header fr-glass-surface">
      <h1>{{ translateLegacy('翻译中心') }}</h1>
      <div class="sidepanel-header-actions">
        <button class="sidepanel-settings-button" type="button" :aria-label="t('sidepanel.openCenter')" :title="t('sidepanel.openCenter')" @click="openSettings('settings-translation-center')"><UiIcon name="sliders" /></button>
        <FrThemeToggle :mode="themeMode" :is-dark="isDarkTheme" size="sm" @toggle="handleThemeToggle" />
      </div>
    </header>
    <p v-if="navigationError" class="sidepanel-error" role="alert">{{ t('sidepanel.settingsError') }}</p>
    <TranslationCenter surface="sidebar" @configure-service="service => openSettings('settings-services', service)" @configure-general="openSettings('settings-general')" />
  </main>
</template>
<script setup lang="ts">
import {computed, onBeforeUnmount, onMounted, ref} from 'vue';
import browser from 'webextension-polyfill';
import {TranslationCenter} from '@/src/features/translation-center/public';
import FrThemeToggle, {type ThemeToggleMode} from '@/src/ui/components/FrThemeToggle.vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {useUiI18n} from '@/src/ui/i18n';
import * as configStore from '@/src/services/config/store';
import {config, subscribeConfig} from '@/src/services/config/store';
import {applyInterfaceFont, applyInterfaceReducedMotion, registerInterfaceAppearanceRoot} from '@/src/ui/interfaceAppearance';

const {t, translateLegacy} = useUiI18n();
const navigationError = ref(false);
const darkMode = window.matchMedia('(prefers-color-scheme: dark)');
const systemDark = ref(darkMode.matches);
const normalizeThemeMode = (value: unknown): ThemeToggleMode => value === 'dark' || value === 'light' || value === 'auto' ? value : 'auto';
const themeMode = ref<ThemeToggleMode>(normalizeThemeMode(config.theme));
const isDarkTheme = computed(() => themeMode.value === 'dark' || (themeMode.value === 'auto' && systemDark.value));
let disposed = false;
let unsubscribe: (() => void) | undefined;
let releaseAppearance: (() => void) | undefined;
function applyAppearance() {
  systemDark.value = darkMode.matches;
  themeMode.value = normalizeThemeMode(config.theme);
  applyInterfaceFont(config.interfaceFont);
  applyInterfaceReducedMotion(config.animations === false);
  document.documentElement.classList.toggle('dark', isDarkTheme.value);
}
async function handleThemeToggle(nextMode: ThemeToggleMode) {
  if (disposed) return;
  config.theme = nextMode;
  applyAppearance();
  const patch = (configStore as {requestConfigPatch?: (value: unknown, send?: unknown) => Promise<void>}).requestConfigPatch;
  if (typeof patch === 'function') {
    try {
      await patch({theme: nextMode}, typeof browser.runtime.sendMessage === 'function' ? browser.runtime.sendMessage.bind(browser.runtime) : undefined);
    } catch {
      // Keep local appearance synced if config bridge is unavailable.
    }
  }
}
async function openSettings(section: string, service?: string) {
  if (disposed) return;
  navigationError.value = false;
  try {
    const query = service ? `?${new URLSearchParams({service})}` : '';
    await browser.tabs.create({url: `${browser.runtime.getURL('options.html')}${query}#${section}`});
  } catch {if (!disposed) navigationError.value = true;}
}
onMounted(() => {
  releaseAppearance = registerInterfaceAppearanceRoot(document.documentElement);
  applyAppearance();unsubscribe = subscribeConfig(applyAppearance);
  darkMode.addEventListener('change', applyAppearance);
});
onBeforeUnmount(() => {
  disposed = true;unsubscribe?.();releaseAppearance?.();
  darkMode.removeEventListener('change', applyAppearance);
});
</script>
