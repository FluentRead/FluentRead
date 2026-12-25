/**
 * @file tests/useThemeMode.test.ts
 * 文件职责：验证 src/ui/useThemeMode.ts 对配置主题、系统深浅色媒体查询、手动同步、同源配置回调与作用域/显式释放的完整行为。
 * 主要内容：覆盖 light/dark/auto 模式切换、空主题回退 auto、matchMedia 事件与无事件回退、无 window 环境延迟水合 syncTheme、subscribeConfig 无参通知、dispose 幂等与销毁后免疫过期事件。
 * 模块边界：仅使用受控配置 store 替身与模拟 matchMedia 对象验证纯 composable 逻辑，不挂载真实浏览器或读写持久存储。
 */

import {effectScope} from 'vue';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  config: {theme: 'auto', animations: true} as Record<string, any>,
  listeners: new Set<(next?: any) => void>(),
  unsubscribeSpy: vi.fn(),
}));

vi.mock('@/src/services/config/store', () => ({
  get config() {
    return mocks.config;
  },
  subscribeConfig: (listener: (next?: any) => void) => {
    mocks.listeners.add(listener);
    return () => {
      mocks.listeners.delete(listener);
      mocks.unsubscribeSpy();
    };
  },
}));

import {configureThemeConfigSource, useThemeMode} from '@/src/ui/useThemeMode';

function createMediaStub(initialMatches = false) {
  let matches = initialMatches;
  const listeners = new Set<(event?: MediaQueryListEvent) => void>();
  const addEventListener = vi.fn((_type: string, fn: (event?: MediaQueryListEvent) => void) => {
    listeners.add(fn);
  });
  const removeEventListener = vi.fn((_type: string, fn: (event?: MediaQueryListEvent) => void) => {
    listeners.delete(fn);
  });
  const media = {
    get matches() {
      return matches;
    },
    addEventListener,
    removeEventListener,
  };
  return {
    media,
    listeners,
    setMatches(value: boolean) {
      matches = value;
    },
    emit(event?: MediaQueryListEvent) {
      for (const fn of [...listeners]) fn(event);
    },
  };
}

it('uses safe auto fallback when no config source has been registered yet', () => {
  const scope = effectScope();
  const handle = scope.run(() => useThemeMode())!;
  expect(handle.configuredTheme.value).toBe('auto');
  handle.dispose();
  scope.stop();
});

describe('useThemeMode', () => {

  beforeEach(() => {
    mocks.config.theme = 'auto';
    mocks.config.animations = true;
    mocks.listeners.clear();
    mocks.unsubscribeSpy.mockClear();
    configureThemeConfigSource({
      getConfig: () => mocks.config as never,
      subscribe: (listener) => {
        mocks.listeners.add(listener);
        return () => {
          mocks.listeners.delete(listener);
          mocks.unsubscribeSpy();
        };
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('tracks config theme, system dark media changes, onConfigChange, and cleans up on scope dispose', () => {
    const stub = createMediaStub(false);
    vi.stubGlobal('window', {matchMedia: vi.fn(() => stub.media)});
    const onConfigChange = vi.fn();

    const scope = effectScope();
    const handle = scope.run(() => useThemeMode({onConfigChange}))!;

    expect(handle.configuredTheme.value).toBe('auto');
    expect(handle.systemDark.value).toBe(false);
    expect(handle.isDarkTheme.value).toBe(false);
    expect(mocks.listeners.size).toBe(1);
    expect(stub.listeners.size).toBe(1);

    // Media change with explicit event.matches
    stub.setMatches(true);
    stub.emit({matches: true} as MediaQueryListEvent);
    expect(handle.systemDark.value).toBe(true);
    expect(handle.isDarkTheme.value).toBe(true);

    // Media change without event.matches falls back to media.matches
    stub.setMatches(false);
    stub.emit(undefined);
    expect(handle.systemDark.value).toBe(false);
    expect(handle.isDarkTheme.value).toBe(false);

    // Config change with explicit snapshot
    mocks.config.theme = 'dark';
    for (const fn of [...mocks.listeners]) fn({...mocks.config});
    expect(handle.configuredTheme.value).toBe('dark');
    expect(handle.isDarkTheme.value).toBe(true);
    expect(onConfigChange).toHaveBeenCalledTimes(1);

    // Config change with light overrides dark system preference
    stub.setMatches(true);
    mocks.config.theme = 'light';
    for (const fn of [...mocks.listeners]) fn({...mocks.config});
    expect(handle.isDarkTheme.value).toBe(false);

    // Config change with undefined argument falls back to shared config & empty theme falls back to auto
    mocks.config.theme = '';
    for (const fn of [...mocks.listeners]) fn(undefined);
    expect(handle.configuredTheme.value).toBe('auto');
    expect(handle.isDarkTheme.value).toBe(true);

    // Scope stop disposes listeners cleanly and idempotently
    scope.stop();
    expect(mocks.listeners.size).toBe(0);
    expect(mocks.unsubscribeSpy).toHaveBeenCalledTimes(1);
    expect(stub.media.removeEventListener).toHaveBeenCalledTimes(1);

    // Repeated explicit dispose is a no-op
    handle.dispose();
    expect(mocks.unsubscribeSpy).toHaveBeenCalledTimes(1);
  });

  it('handles missing window initially, lazily binds matchMedia on syncTheme, and ignores callbacks after dispose', () => {
    vi.stubGlobal('window', undefined);
    const leakedMediaHandlers: Array<(event?: MediaQueryListEvent) => void> = [];
    const leakedConfigHandlers: Array<(next?: any) => void> = [];

    const handle = useThemeMode();
    expect(handle.systemDark.value).toBe(false);
    expect(handle.isDarkTheme.value).toBe(false);
    for (const fn of mocks.listeners) leakedConfigHandlers.push(fn);

    // Window becomes available later (e.g. after configReady hydration)
    const stub = createMediaStub(true);
    vi.stubGlobal('window', {matchMedia: vi.fn(() => stub.media)});
    mocks.config.theme = 'auto';
    handle.syncTheme();
    expect(handle.systemDark.value).toBe(true);
    expect(handle.isDarkTheme.value).toBe(true);
    for (const fn of stub.listeners) leakedMediaHandlers.push(fn);

    // Calling syncTheme again with existing media refreshes without re-subscribing
    stub.setMatches(false);
    mocks.config.theme = 'dark';
    handle.syncTheme();
    expect(handle.configuredTheme.value).toBe('dark');
    expect(handle.systemDark.value).toBe(false);
    expect(stub.media.addEventListener).toHaveBeenCalledTimes(1);

    // Replacing window.matchMedia at runtime is picked up immediately by subscribeConfig & syncTheme
    vi.stubGlobal('window', {matchMedia: () => ({matches: true})});
    mocks.config.theme = 'auto';
    leakedConfigHandlers[0]?.({theme: 'auto'});
    expect(handle.systemDark.value).toBe(true);
    expect(handle.isDarkTheme.value).toBe(true);

    vi.stubGlobal('window', {matchMedia: () => ({matches: false})});
    handle.syncTheme();
    expect(handle.systemDark.value).toBe(false);
    expect(handle.isDarkTheme.value).toBe(false);

    // If window becomes unavailable later, falls back to previously bound media instance
    stub.setMatches(true);
    vi.stubGlobal('window', undefined);
    handle.syncTheme();
    expect(handle.systemDark.value).toBe(true);

    // Dispose and verify stale callbacks & syncTheme are ignored
    handle.dispose();
    mocks.config.theme = 'light';
    handle.syncTheme();
    leakedConfigHandlers[0]?.({theme: 'light'});
    leakedMediaHandlers[0]?.({matches: false} as MediaQueryListEvent);
    expect(handle.configuredTheme.value).toBe('auto');
    expect(handle.systemDark.value).toBe(true);
  });
});
