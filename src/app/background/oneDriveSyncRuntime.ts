/**
 * @file src/app/background/oneDriveSyncRuntime.ts
 * 文件职责：在扩展后台装配 Microsoft OneDrive PKCE 授权、应用文件夹存储、端到端口令仓库、学习资产同步与可信设置页消息处理器。
 * 主要内容：从构建宏读取可选公开 Client ID、连接 browser.storage.session 短期令牌存储、接入完整配置导入导出及共享修改队列，并在所属设置页签关闭或重新加载时取消待确认同步。
 * 模块边界：仅负责依赖装配；不自行实现差异合并或向设置页返回访问令牌与口令明文。
 */
import browser from 'webextension-polyfill';
import {config, configReady, prepareHydratedConfigForExport, saveConfig} from '@/src/services/config/store';
import {prepareConfigForImport} from '@/src/core/config/transfer';
import {configStorage} from '@/src/platform/storage/configStorageRuntime';
import {PersonalCorrectionRepository} from '@/src/platform/storage/personalCorrectionRepository';
import {vocabularyBook} from '@/src/features/vocabulary/repository';
import {MaterialRepository} from '@/src/features/vocabulary/materialRepository';
import {createOneDriveAuth, OneDriveError, type OneDriveIdentity} from '@/src/platform/onedrive/auth';
import {createOneDriveApi} from '@/src/platform/onedrive/api';
import {ONEDRIVE_MESSAGE_TYPE, ONEDRIVE_STATE_KEY} from '@/src/platform/onedrive/constants';
import {createOneDriveSync} from '@/src/services/config/oneDriveSync';
import {createLearningCloudSync} from '@/src/services/config/learningCloudSync';
import {createCloudPassphraseStore, type CloudPassphraseSessionStorage} from '@/src/services/config/cloudPassphraseStore';
import {createCloudSyncHandler, type CloudSyncHandlerMessage} from './handlers/cloudSyncHandler';
import {isTrustedSettingsSender} from './handlers/trustedSettingsSender';
import type {ConfigMutationCoordinator} from './handlers/configPersistence';

declare const __FLUENTREAD_ONEDRIVE_CLIENT_ID__: string | undefined;

export interface OneDriveSyncMessage extends CloudSyncHandlerMessage {
    type: typeof ONEDRIVE_MESSAGE_TYPE;
}

export interface OneDriveSyncRuntimeOptions {
    clientId?: string;
}

export function createOneDriveSyncRuntime(
    mutations: ConfigMutationCoordinator,
    options?: OneDriveSyncRuntimeOptions,
) {
    const configuredClientId = options?.clientId !== undefined
        ? options.clientId.trim()
        : typeof __FLUENTREAD_ONEDRIVE_CLIENT_ID__ === 'string'
            ? __FLUENTREAD_ONEDRIVE_CLIENT_ID__.trim()
            : '';
    const sessionStorage = (browser.storage as unknown as {session?: CloudPassphraseSessionStorage}).session;
    const identity = (browser as unknown as {identity?: OneDriveIdentity}).identity;
    const passphrases = createCloudPassphraseStore({
        provider: 'onedrive',
        deviceStorage: configStorage,
        sessionStorage,
    });
    const learning = createLearningCloudSync({
        vocabulary: vocabularyBook,
        personalCorrections: new PersonalCorrectionRepository(configStorage),
        materials: new MaterialRepository(),
    });
    const service = createOneDriveSync({
        auth: createOneDriveAuth({
            clientId: configuredClientId,
            identity,
            sessionStorage,
            fetch: (...args) => fetch(...args),
            now: Date.now,
        }),
        api: createOneDriveApi((...args) => fetch(...args)),
        snapshot: prepareHydratedConfigForExport,
        async apply(value) {
            await configReady;
            const imported = prepareConfigForImport({...value, videoServiceDefaultMigrated: true}, config, {credentialMode: 'replace'});
            if (!imported) throw new Error('配置导入失败');
            imported.uiLanguageSetupCompleted = config.uiLanguageSetupCompleted;
            await saveConfig(imported, {recordHistory: true, immediateHistory: true});
        },
        async readState() {
            await configReady;
            return configStorage.getItem(ONEDRIVE_STATE_KEY);
        },
        writeState: state => configStorage.setItem(ONEDRIVE_STATE_KEY, state),
        now: Date.now,
        learning,
    });
    browser.tabs.onRemoved.addListener((tabId: number) => {
        void service.cancelTab(tabId).catch(() => undefined);
    });
    browser.tabs.onUpdated.addListener((tabId: number, change: {status?: string}) => {
        if (change.status === 'loading') void service.cancelTab(tabId).catch(() => undefined);
    });
    return createCloudSyncHandler<OneDriveSyncMessage>({
        type: ONEDRIVE_MESSAGE_TYPE,
        service: {
            ...service,
            commit: (...args) => mutations.run(() => service.commit(...args)),
        },
        trusted: sender => isTrustedSettingsSender(sender, browser.runtime.id, browser.runtime.getURL('options.html')),
        passphrases,
        errors: {
            untrusted: {success: false, error: 'OneDrive 同步仅允许从扩展设置页面操作。'},
            invalidAction: {success: false, error: '无效的 OneDrive 同步操作。'},
        },
        mapError(error) {
            if (error instanceof OneDriveError) {
                return {success: false, error: error.message, errorKey: error.errorKey};
            }
            return undefined;
        },
    });
}
