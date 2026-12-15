/**
 * @file src/ui/useThemeMode.ts
 * 文件职责：为扩展页面与隔离 Shadow UI 组件提供统一的主题模式（light/dark/auto）响应与系统配色媒体查询订阅，消除各组件重复维护配置订阅与 matchMedia 监听清理的样板代码。
 * 主要内容：定义 ThemeModeOptions 与 ThemeModeHandle，基于既有 config 仓库的 subscribeConfig 与 window.matchMedia('(prefers-color-scheme: dark)') 派生响应式 configuredTheme、systemDark 与 isDarkTheme，支持 configReady 水合后的 syncTheme() 手动同步、同源配置变更回调 onConfigChange，以及借助 onScopeDispose 与显式 dispose() 自动释放全部监听。
 * 模块边界：本文件属于共享 UI 基础设施层，仅消费配置仓库只读订阅与浏览器媒体查询 API，不建立并行状态仓库、不写回配置、不直接修改 DOM 属性或类名。
 */

import {computed, onScopeDispose, ref, type ComputedRef, type Ref} from 'vue';
import {config, subscribeConfig} from '@/src/services/config/store';

export interface ThemeModeOptions {
  /** 与主题订阅共享同一次 subscribeConfig 回调，便于宿主组件在配置变化时同步其它轻量偏好。 */
  onConfigChange?: (nextConfig: typeof config) => void;
}

export interface ThemeModeHandle {
  configuredTheme: Ref<string>;
  systemDark: Ref<boolean>;
  isDarkTheme: ComputedRef<boolean>;
  /** 主动重新读取当前 config.theme 与系统暗色媒体查询（例如 await configReady 之后）。 */
  syncTheme: () => void;
  /** 立即释放配置与媒体查询监听（组件卸载或 EffectScope 停止时也会自动调用）。 */
  dispose: () => void;
}

const DARK_MEDIA_QUERY = '(prefers-color-scheme: dark)';

function readConfiguredTheme(value?: string): string {
  return value || 'auto';
}

function readDarkThemeMedia(): MediaQueryList | undefined {
  return globalThis.window?.matchMedia?.(DARK_MEDIA_QUERY);
}

export function useThemeMode(options?: ThemeModeOptions): ThemeModeHandle {
  const configuredTheme = ref(readConfiguredTheme(config.theme));
  let media = readDarkThemeMedia();
  const systemDark = ref(Boolean(media?.matches));
  let disposed = false;

  const isDarkTheme = computed(
    () => configuredTheme.value === 'dark' || (configuredTheme.value === 'auto' && systemDark.value),
  );

  const readSystemDark = (): boolean => Boolean((readDarkThemeMedia() ?? media)?.matches);

  const handleMediaChange = (event?: MediaQueryListEvent): void => {
    if (disposed) return;
    systemDark.value = typeof event?.matches === 'boolean' ? event.matches : readSystemDark();
  };

  media?.addEventListener?.('change', handleMediaChange);

  const syncTheme = (): void => {
    if (disposed) return;
    configuredTheme.value = readConfiguredTheme(config.theme);
    if (!media) {
      media = readDarkThemeMedia();
      media?.addEventListener?.('change', handleMediaChange);
    }
    systemDark.value = readSystemDark();
  };

  const stopConfig = subscribeConfig((nextConfig) => {
    if (disposed) return;
    const resolved = nextConfig ?? config;
    configuredTheme.value = readConfiguredTheme(resolved.theme);
    systemDark.value = readSystemDark();
    options?.onConfigChange?.(resolved);
  });

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    stopConfig();
    media?.removeEventListener?.('change', handleMediaChange);
    media = undefined;
  };

  onScopeDispose(dispose, true);

  return {
    configuredTheme,
    systemDark,
    isDarkTheme,
    syncTheme,
    dispose,
  };
}
