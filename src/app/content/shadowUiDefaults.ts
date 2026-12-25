/**
 * @file src/app/content/shadowUiDefaults.ts
 * 文件职责：在应用组合根层向 Shadow UI 平台适配器一次性注册共享设计令牌 CSS 与默认 Vue i18n 插件工厂。
 * 主要内容：导出幂等的 `ensureAppShadowUiDefaults`，把 `@/src/ui/styles/shadow-tokens.css?inline` 与 `createUiI18nPlugin({shared: true})` 注入 `src/platform/shadow-ui`。
 * 模块边界：位于 src/app/content 组装层，负责桥接 UI 层资源与 platform 层挂载机制，避免 platform/shadow-ui 反向静态依赖 src/ui。
 */
import {configureShadowUiDefaults} from '@/src/platform/shadow-ui';
import {createUiI18nPlugin} from '@/src/ui/i18n';
import shadowTokensCss from '@/src/ui/styles/shadow-tokens.css?inline';
import {ensureSharedUiPortsRegistered} from '@/src/app/ui/registerUiPorts';

let registered = false;

/** 幂等注册扩展与 userscript 内容层共享的 Shadow UI 令牌样式与默认 i18n 配置。 */
export function ensureAppShadowUiDefaults(): void {
    ensureSharedUiPortsRegistered();
    if (registered) return;
    registered = true;
    configureShadowUiDefaults({
        sharedTokensCss: shadowTokensCss,
        defaultConfigureApp: (app) => {
            app.use(createUiI18nPlugin({shared: true}));
        },
    });
}
