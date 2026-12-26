/**
 * @file tests/registerUiPorts.test.ts
 * 文件职责：验证应用组合根 UI 端口注册器与共享字节/摘要工具的完整行为。
 * 主要内容：测试 ensureSharedUiPortsRegistered 与 ensureAppUiPortsRegistered 的幂等性及接线回调，并覆盖 sha256HexAsync 的文本与子视图输入路径。
 * 模块边界：隔离配置存储与语言包/字体加载服务，不启动真实浏览器或发起网络请求。
 */
import {describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
    configureUiI18nRuntimePorts: vi.fn(),
    configureThemeConfigSource: vi.fn(),
    configureInterfaceFontRuntime: vi.fn(),
    requestConfigPatch: vi.fn(async () => undefined),
    subscribeConfig: vi.fn(() => () => undefined),
    getConfigRevision: vi.fn(() => 7),
    ensureUiLanguageBundle: vi.fn(async () => true),
    createInterfaceFontLoader: vi.fn(),
    getCachedInterfaceFonts: vi.fn(async () => ['system']),
    config: {uiLanguage: 'en-US', theme: 'dark'},
    configReady: Promise.resolve(),
}));

vi.mock('@/src/ui/i18n', () => ({configureUiI18nRuntimePorts: mocks.configureUiI18nRuntimePorts}));
vi.mock('@/src/ui/useThemeMode', () => ({configureThemeConfigSource: mocks.configureThemeConfigSource}));
vi.mock('@/src/ui/interfaceAppearance', () => ({configureInterfaceFontRuntime: mocks.configureInterfaceFontRuntime}));
vi.mock('@/src/services/config/store', () => ({
    config: mocks.config,
    configReady: mocks.configReady,
    getConfigRevision: mocks.getConfigRevision,
    requestConfigPatch: mocks.requestConfigPatch,
    subscribeConfig: mocks.subscribeConfig,
}));
vi.mock('@/src/platform/i18n/uiLanguageBundles', () => ({ensureUiLanguageBundle: mocks.ensureUiLanguageBundle}));
vi.mock('@/src/services/interfaceFonts', () => ({
    createInterfaceFontLoader: mocks.createInterfaceFontLoader,
    getCachedInterfaceFonts: mocks.getCachedInterfaceFonts,
}));

import {ensureAppUiPortsRegistered, ensureSharedUiPortsRegistered} from '@/src/app/ui/registerUiPorts';
import {sha256HexAsync, toOwnedBufferView} from '@/src/shared/function/bytes';
import {
    VOCABULARY_BOOK_EXPORT_FORMAT,
    VOCABULARY_BOOK_EXPORT_VERSION,
    VOCABULARY_ENTRY_SCHEMA_VERSION,
} from '@/src/core/learning/vocabularyTypes';

describe('registerUiPorts and shared bytes utilities', () => {
    it('wires shared and font UI ports idempotently', async () => {
        ensureSharedUiPortsRegistered();
        ensureSharedUiPortsRegistered();
        expect(mocks.configureUiI18nRuntimePorts).toHaveBeenCalledOnce();
        expect(mocks.configureThemeConfigSource).toHaveBeenCalledOnce();
        expect(mocks.configureInterfaceFontRuntime).not.toHaveBeenCalled();

        const i18nPorts = mocks.configureUiI18nRuntimePorts.mock.calls[0][0];
        expect(i18nPorts.getUiLanguage()).toBe('en-US');
        await i18nPorts.requestConfigPatch({uiLanguage: 'en-US', uiLanguageSetupCompleted: true}, vi.fn());
        expect(mocks.requestConfigPatch).toHaveBeenCalledOnce();

        const themePorts = mocks.configureThemeConfigSource.mock.calls[0][0];
        expect(themePorts.getConfig()).toBe(mocks.config);

        ensureAppUiPortsRegistered();
        ensureAppUiPortsRegistered();
        expect(mocks.configureUiI18nRuntimePorts).toHaveBeenCalledOnce();
        expect(mocks.configureInterfaceFontRuntime).toHaveBeenCalledOnce();
        expect(mocks.configureInterfaceFontRuntime).toHaveBeenCalledWith({
            createLoader: mocks.createInterfaceFontLoader,
            getCachedFonts: mocks.getCachedInterfaceFonts,
        });
    });

    it('hashes strings and Uint8Array slices via sha256HexAsync and exposes vocabulary format constants', async () => {
        const expected = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
        expect(await sha256HexAsync('hello')).toBe(expected);
        const raw = new TextEncoder().encode('--hello--');
        const slice = raw.subarray(2, 7);
        const owned = toOwnedBufferView(slice);
        expect(owned.byteOffset).toBe(0);
        expect(owned.byteLength).toBe(5);
        expect(toOwnedBufferView(owned)).toBe(owned);
        expect(await sha256HexAsync(slice)).toBe(expected);

        expect(VOCABULARY_BOOK_EXPORT_FORMAT).toBe('fluentread-vocabulary-book');
        expect(VOCABULARY_BOOK_EXPORT_VERSION).toBe(1);
        expect(VOCABULARY_ENTRY_SCHEMA_VERSION).toBe(1);
    });
});
