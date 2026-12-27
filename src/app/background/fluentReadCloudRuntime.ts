/**
 * @file src/app/background/fluentReadCloudRuntime.ts
 * 文件职责：在扩展后台装配 FluentRead 零知识云同步服务的存储、密钥仓库、单词本同步、配置持久化队列与定时自动同步。
 * 主要内容：将后台加密 configStorage、受信任 session 存储、IndexedDB 不可导出 VMK 仓库、vocabularyBook 与 browser.alarms 注入到 FluentReadCloudSyncService，并导出受设置页鉴权保护的消息处理器。
 * 模块边界：仅负责后台依赖组装与闹钟启动，不实现密码学算法、同步合并或 HTTP 协议细节。
 */
import {config, configReady, prepareHydratedConfigForExport, saveConfig} from '@/src/services/config/store';
import {prepareConfigForImport} from '@/src/core/config/transfer';
import {configStorage} from '@/src/platform/storage/configStorageRuntime';
import {PersonalCorrectionRepository} from '@/src/platform/storage/personalCorrectionRepository';
import {vocabularyBook} from '@/src/features/vocabulary/repository';
import {MaterialRepository} from '@/src/features/vocabulary/materialRepository';
import {createLearningCloudSync} from '@/src/services/config/learningCloudSync';
import {createVaultKeyStore, type VaultKeySessionStorage} from '@/src/platform/fluentread-cloud/vaultKeyStore';
import {
    checkFirefoxPiiDataCollectionConsent,
    createFluentReadCloudSync,
    type FirefoxDataCollectionPermissionsApi,
    type FluentReadCloudAlarmApi,
} from '@/src/services/config/fluentReadCloudSync';
import {createFluentReadCloudSyncHandler} from './handlers/fluentReadCloudSync';
import {isTrustedSettingsSender} from './handlers/trustedSettingsSender';
import {consumePendingCloudAutoSyncAlarm} from './lazyMessageHandlers';
import {FLUENTREAD_CLOUD_AUTO_SYNC_ALARM} from '@/src/platform/fluentread-cloud/types';
import type {ConfigMutationCoordinator} from './handlers/configPersistence';

export function createFluentReadCloudRuntime(mutations: ConfigMutationCoordinator) {
    const sessionStorage = (browser?.storage as unknown as {session?: VaultKeySessionStorage} | undefined)?.session;
    const keyStore = createVaultKeyStore({
        sessionStorage,
    });
    const learning = createLearningCloudSync({
        vocabulary: vocabularyBook,
        personalCorrections: new PersonalCorrectionRepository(configStorage),
        materials: new MaterialRepository(),
    });
    const alarms = (browser as unknown as {alarms?: FluentReadCloudAlarmApi} | undefined)?.alarms;
    const service = createFluentReadCloudSync({
        storage: configStorage,
        keyStore,
        fetch: (...args) => fetch(...args),
        snapshotConfig: prepareHydratedConfigForExport,
        applyConfig: value => mutations.run(async () => {
            await configReady;
            const imported = prepareConfigForImport(
                {...value, videoServiceDefaultMigrated: true, selectionTranslatorMultiClickDefaultMigrated: true},
                config,
                {credentialMode: 'replace'},
            );
            if (!imported) throw new Error('云端配置导入失败');
            imported.uiLanguageSetupCompleted = config.uiLanguageSetupCompleted;
            await saveConfig(imported, {recordHistory: true, immediateHistory: true});
        }),
        learning,
        alarms,
        hasPrivacyConsent: () => checkFirefoxPiiDataCollectionConsent(
            (browser as unknown as {permissions?: FirefoxDataCollectionPermissionsApi} | undefined)?.permissions,
            import.meta.env.BROWSER === 'firefox',
        ),
        deviceName: () => {
            const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
            if (ua.includes('Firefox')) return 'FluentRead Firefox';
            if (ua.includes('Edg/')) return 'FluentRead Edge';
            if (ua.includes('Safari') && !ua.includes('Chrome')) return 'FluentRead Safari';
            return 'FluentRead Chrome';
        },
        platform: () => 'browser-extension',
        isOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false,
        now: Date.now,
    });
    void service.installAutoSync().then(() => {
        if (consumePendingCloudAutoSyncAlarm(FLUENTREAD_CLOUD_AUTO_SYNC_ALARM)) {
            void service.runAutoSync().catch(() => undefined);
        }
    }).catch(() => undefined);
    return createFluentReadCloudSyncHandler(
        service,
        sender => isTrustedSettingsSender(sender, browser.runtime.id, browser.runtime.getURL('options.html')),
    );
}
