/**
 * @file src/app/ui/registerUiPorts.ts
 * 文件职责：在应用组合根层一次性把配置仓库、界面语言包按需加载器与字体缓存运行时注入 src/ui 各适配器端口。
 * 主要内容：导出幂等的 `ensureSharedUiPortsRegistered`（仅接线 i18n 与主题配置源，供内容脚本与 Shadow UI 轻量使用）以及 `ensureAppUiPortsRegistered`（额外接线扩展页面字体下载与缓存运行时），消除 src/ui 对 services 与 platform 的静态逆向依赖。
 * 模块边界：位于 src/app/ui 组合根边界，只做依赖接线，不持有状态副本、不修改 DOM 或触发网络请求。
 */
import {ensureUiLanguageBundle} from '@/src/platform/i18n/uiLanguageBundles';
import {
    config,
    configReady,
    getConfigRevision,
    requestConfigPatch,
    subscribeConfig,
} from '@/src/services/config/store';
import type {ConfigMessageSender} from '@/src/services/config/protocol';
import {createInterfaceFontLoader, getCachedInterfaceFonts} from '@/src/services/interfaceFonts';
import {configureUiI18nRuntimePorts} from '@/src/ui/i18n';
import {configureInterfaceFontRuntime} from '@/src/ui/interfaceAppearance';
import {configureThemeConfigSource} from '@/src/ui/useThemeMode';

let sharedRegistered = false;
let fontRegistered = false;

/** 幂等注册内容脚本与扩展页面共享的 i18n 与主题配置源端口（不含字体下载运行时）。 */
export function ensureSharedUiPortsRegistered(): void {
    if (sharedRegistered) return;
    sharedRegistered = true;
    configureUiI18nRuntimePorts({
        getUiLanguage: () => config.uiLanguage,
        configReady,
        getConfigRevision,
        subscribeConfig,
        requestConfigPatch: (patch, sendMessage) => (
            requestConfigPatch(patch, sendMessage as ConfigMessageSender)
        ),
        ensureUiLanguageBundle,
    });
    configureThemeConfigSource({
        getConfig: () => config,
        subscribe: subscribeConfig,
    });
}

/** 幂等注册 src/ui 运行时所需的全部端口（含扩展页面字体加载与缓存运行时）。 */
export function ensureAppUiPortsRegistered(): void {
    ensureSharedUiPortsRegistered();
    if (fontRegistered) return;
    fontRegistered = true;
    configureInterfaceFontRuntime({
        createLoader: createInterfaceFontLoader,
        getCachedFonts: getCachedInterfaceFonts,
    });
}
