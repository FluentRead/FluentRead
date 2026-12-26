/**
 * @file src/app/background/configMessageHandlers.ts
 * 文件职责：集中组装后台配置消息处理器，使保存、翻译计数、历史恢复和自动备份恢复共享同一条修改队列。
 * 主要内容：连接配置 store 与配置消息 handler，让保存与补丁批次复用持久化实例；云同步处理器采用零动态 import 的首次消息或自动同步闹钟按需实例化，当 FluentRead 云处于关闭状态时改由静态禁用 handler 拦截并清理遗留自动同步闹钟，同时登记官方规则的读取及更新入口，并在非 Chrome 构建中通过编译期裁剪跳过 Google Drive 同步运行时以降低后台冷启动开销。
 * 模块边界：本文件属于后台 composition root，只负责依赖接线；消息参数校验位于 handlers，配置归一化、持久化和恢复规则位于 services/config。
 */
import {
    applyConfigHistoryAction,
    config,
    configHistoryReady,
    configReady,
    getConfigRevision,
    incrementConfigCount,
    prepareConfigPatchRequest,
    prepareConfigSaveRequest,
    saveConfig,
    subscribeConfig,
} from '@/src/services/config/store';
import {
    configAutoBackupsReady,
    restoreConfigAutoBackup,
} from '@/src/services/config/autoBackupStore';
import {configStorage} from '@/src/platform/storage/configStorageRuntime';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {ONEDRIVE_MESSAGE_TYPE} from '@/src/platform/onedrive/constants';
import {DROPBOX_SYNC_MESSAGE_TYPE} from '@/src/platform/dropbox/constants';
import {BROWSER_SYNC_MESSAGE_TYPE} from '@/src/platform/browser-sync/constants';
import {GITHUB_GIST_MESSAGE_TYPE} from '@/src/platform/github-gist/constants';
import {
    FLUENTREAD_CLOUD_AUTO_SYNC_ALARM,
    FLUENTREAD_CLOUD_MESSAGE_TYPE,
    resolveFluentReadCloudEnabled,
} from '@/src/platform/fluentread-cloud/types';
import {createGoogleDriveSyncRuntime} from './googleDriveSyncRuntime';
import {createWebDavBackupRuntime} from './webDavBackupRuntime';
import {createOneDriveSyncRuntime} from './oneDriveSyncRuntime';
import {createDropboxSyncRuntime} from './dropboxSyncRuntime';
import {createBrowserSyncRuntime} from './browserSyncRuntime';
import {createGitHubGistSyncRuntime} from './githubGistSyncRuntime';
import {createFluentReadCloudRuntime} from './fluentReadCloudRuntime';
import {isTrustedSettingsSender} from './handlers/trustedSettingsSender';
import {
    consumePendingCloudAutoSyncAlarm,
    createLazySingleBackgroundHandler,
    createLazySingleBackgroundHandlerHandle,
    markPendingCloudAutoSyncAlarm,
    type LazySingleBackgroundHandlerHandle,
} from './lazyMessageHandlers';
import {createConfigAutoBackupRestoreHandler} from './handlers/configAutoBackup';
import {
    createConfigStorageReadHandler,
    createPopupBootstrapHandler,
    createPopupStartupHandler,
} from './handlers/configStorage';
import {createPopupViewModelMirror, type PopupViewModelSessionStorage} from './popupViewModelMirror';
import {createConfigCountIncrementHandler} from './handlers/configCount';
import {createConfigHistoryHandler} from './handlers/configHistory';
import {createOfficialSiteRuleHandlers} from './officialSiteRuleRuntime';
import {installDefaultServiceShortcut} from './defaultServiceShortcut';
import type {TabTranslationStateStore} from './tabTranslationState';
import {backgroundConfigMutations} from './configMutationQueue';
import {
    createConfigPersistenceBatchHandler,
    createConfigPersistenceHandler,
    type ConfigPersistenceContext,
} from './handlers/configPersistence';

const GOOGLE_DRIVE_SYNC_MESSAGE_TYPE = 'googleDriveEncryptedSync' as const;
const WEBDAV_BACKUP_MESSAGE_TYPE = 'webDavConfigBackup' as const;
const WEBDAV_AUTO_SYNC_ALARM = 'fluentread-cloud-auto-sync' as const;
const BROWSER_SYNC_AUTO_SYNC_ALARM = 'fluentread-cloud-auto-sync:browser-sync' as const;
const GITHUB_GIST_AUTO_SYNC_ALARM = 'fluentread-cloud-auto-sync:github-gist' as const;
const GOOGLE_DRIVE_CHROME_ONLY_REASON = 'Google Drive 同步仅支持桌面版 Google Chrome；请改用 WebDAV 或本地备份。';
const FLUENTREAD_CLOUD_DISABLED_REASON = 'FluentRead 云同步暂未开放。';

function createDisabledFluentReadCloudHandler<TContext extends ConfigPersistenceContext>(): BackgroundMessageHandler<TContext> {
    return {
        type: FLUENTREAD_CLOUD_MESSAGE_TYPE,
        async handle(_message, context) {
            if (!isTrustedSettingsSender(context.sender, browser.runtime.id, browser.runtime.getURL('options.html'))) {
                return {
                    success: false,
                    code: 'UNAUTHORIZED',
                    error: 'FluentRead 云同步仅允许从扩展设置页面操作。',
                };
            }
            return {
                success: false,
                code: 'UNAVAILABLE',
                error: FLUENTREAD_CLOUD_DISABLED_REASON,
            };
        },
    };
}

function createUnsupportedGoogleDriveSyncHandler<TContext extends ConfigPersistenceContext>(): BackgroundMessageHandler<TContext> {
    return {
        type: GOOGLE_DRIVE_SYNC_MESSAGE_TYPE,
        async handle(message, context) {
            if (!isTrustedSettingsSender(context.sender, browser.runtime.id, browser.runtime.getURL('options.html'))) {
                return {success: false, error: 'Google Drive 同步仅允许从扩展设置页面操作。'};
            }
            const action = (message as {action?: unknown}).action;
            if (action === 'status') {
                return {success: true, data: {available: false, reason: GOOGLE_DRIVE_CHROME_ONLY_REASON, account: null, lastSyncedAt: null}};
            }
            if (action === 'passphraseStatus') {
                return {success: true, data: {mode: 'app', hasStoredPassphrase: false, storageScope: 'none'}};
            }
            return {success: false, error: GOOGLE_DRIVE_CHROME_ONLY_REASON};
        },
    };
}

/** 把配置保存、计数、历史与备份恢复放入同一 mutation 队列；云同步处理器按首次消息或对应自动同步闹钟延迟实例化。 */
export function createConfigBackgroundHandlers<TContext extends ConfigPersistenceContext>(
    registerContentReceiver?: (sender: ConfigPersistenceContext['sender']) => Promise<void>,
    tabTranslationStates?: TabTranslationStateStore,
): Array<BackgroundMessageHandler<TContext>> {
    // 与右键菜单等后台内部写入共用同一条队列，防止并发保存相互覆盖。
    const mutations = backgroundConfigMutations;
    if (tabTranslationStates) installDefaultServiceShortcut(tabTranslationStates, mutations);
    const isExtensionUrl = (url: string) => url.startsWith(browser.runtime.getURL('/'));
    const googleDriveHandler: BackgroundMessageHandler<TContext> = (import.meta.env.BROWSER === 'safari'
        || import.meta.env.BROWSER === 'firefox'
        || import.meta.env.BROWSER === 'edge')
        ? createUnsupportedGoogleDriveSyncHandler<TContext>()
        : createLazySingleBackgroundHandler<TContext>(
            GOOGLE_DRIVE_SYNC_MESSAGE_TYPE,
            () => createGoogleDriveSyncRuntime(mutations) as BackgroundMessageHandler<TContext>,
        );
    const webDavHandle = createLazySingleBackgroundHandlerHandle<TContext>(
        WEBDAV_BACKUP_MESSAGE_TYPE,
        () => createWebDavBackupRuntime(mutations) as BackgroundMessageHandler<TContext>,
    );
    const oneDriveHandler = createLazySingleBackgroundHandler<TContext>(
        ONEDRIVE_MESSAGE_TYPE,
        () => createOneDriveSyncRuntime(mutations) as BackgroundMessageHandler<TContext>,
    );
    const dropboxHandler = createLazySingleBackgroundHandler<TContext>(
        DROPBOX_SYNC_MESSAGE_TYPE,
        () => createDropboxSyncRuntime(mutations) as BackgroundMessageHandler<TContext>,
    );
    const browserSyncHandle = createLazySingleBackgroundHandlerHandle<TContext>(
        BROWSER_SYNC_MESSAGE_TYPE,
        () => createBrowserSyncRuntime(mutations) as BackgroundMessageHandler<TContext>,
    );
    const githubGistHandle = createLazySingleBackgroundHandlerHandle<TContext>(
        GITHUB_GIST_MESSAGE_TYPE,
        () => createGitHubGistSyncRuntime(mutations) as BackgroundMessageHandler<TContext>,
    );
    const fluentReadCloudEnabled = resolveFluentReadCloudEnabled(import.meta.env);
    const fluentReadCloudHandle = fluentReadCloudEnabled
        ? createLazySingleBackgroundHandlerHandle<TContext>(
            FLUENTREAD_CLOUD_MESSAGE_TYPE,
            () => createFluentReadCloudRuntime(mutations) as BackgroundMessageHandler<TContext>,
        )
        : undefined;
    const fluentReadCloudHandler: BackgroundMessageHandler<TContext> = fluentReadCloudHandle?.handler
        ?? createDisabledFluentReadCloudHandler<TContext>();
    const autoSyncAlarmHandlers: Record<string, LazySingleBackgroundHandlerHandle<TContext>> = {
        [WEBDAV_AUTO_SYNC_ALARM]: webDavHandle,
        [BROWSER_SYNC_AUTO_SYNC_ALARM]: browserSyncHandle,
        [GITHUB_GIST_AUTO_SYNC_ALARM]: githubGistHandle,
        ...(fluentReadCloudHandle ? {[FLUENTREAD_CLOUD_AUTO_SYNC_ALARM]: fluentReadCloudHandle} : {}),
    };
    const alarms = (browser as unknown as {
        alarms?: {
            clear?: (name: string) => Promise<boolean> | boolean;
            onAlarm?: {addListener?: (listener: (alarm: {name?: string}) => void) => void};
        };
    }).alarms;
    const clearDisabledFluentReadCloudAlarm = () => {
        void Promise.resolve(alarms?.clear?.(FLUENTREAD_CLOUD_AUTO_SYNC_ALARM)).catch(() => undefined);
    };
    if (!fluentReadCloudEnabled) clearDisabledFluentReadCloudAlarm();
    alarms?.onAlarm?.addListener?.((alarm) => {
        const alarmName = typeof alarm?.name === 'string' ? alarm.name : '';
        if (!fluentReadCloudEnabled && alarmName === FLUENTREAD_CLOUD_AUTO_SYNC_ALARM) {
            clearDisabledFluentReadCloudAlarm();
            return;
        }
        const target = alarmName ? autoSyncAlarmHandlers[alarmName] : undefined;
        if (!target || target.isLoaded()) return;
        markPendingCloudAutoSyncAlarm(alarmName);
        try {
            target.preload();
        } catch (error) {
            consumePendingCloudAutoSyncAlarm(alarmName);
            console.warn('[FluentRead] 云自动同步运行时按需初始化失败', error);
        }
    });
    const persistence = createConfigPersistenceHandler({
        ready: configReady,
        getCurrentConfig: () => config,
        prepareConfigPatchRequest,
        prepareConfigSaveRequest,
        saveConfig,
        getCurrentRevision: getConfigRevision,
        runMutation: mutations.run,
        isExtensionUrl,
    });
    const popupVmMirror = createPopupViewModelMirror({
        ready: configReady,
        getConfig: () => config,
        getRevision: getConfigRevision,
        subscribe: subscribeConfig,
        getExtVersion: () => {
            try {
                return browser.runtime.getManifest().version || '';
            } catch {
                return '';
            }
        },
        sessionStorage: (browser.storage as {session?: PopupViewModelSessionStorage} | undefined)?.session,
        warn: (message, error) => console.warn(message, error),
    });
    return [
        ...createOfficialSiteRuleHandlers<TContext>(),
        googleDriveHandler,
        webDavHandle.handler,
        oneDriveHandler,
        dropboxHandler,
        browserSyncHandle.handler,
        githubGistHandle.handler,
        fluentReadCloudHandler,
        createPopupStartupHandler({
            ready: configReady,
            getSetupCompleted: () => config.uiLanguageSetupCompleted,
            isExtensionUrl,
        }),
        createPopupBootstrapHandler({
            ready: configReady,
            getPopupViewModel: () => popupVmMirror.syncNow(),
            isExtensionUrl,
        }),
        createConfigStorageReadHandler({
            ready: configReady,
            registerContentReceiver,
            read: async key => {
                if (key === 'local:configHistory') await configHistoryReady;
                if (key === 'local:configAutoBackups') await configAutoBackupsReady;
                return configStorage.getItem(key);
            },
            watch: typeof configStorage.watch === 'function'
                ? (key, listener) => configStorage.watch(key, listener)
                : undefined,
            isExtensionUrl,
        }),
        createConfigCountIncrementHandler((delta, operationId) => (
            mutations.run(() => incrementConfigCount(delta, operationId))
        )),
        createConfigHistoryHandler((action, version) => (
            mutations.run(() => applyConfigHistoryAction(action, version))
        ), isExtensionUrl),
        createConfigAutoBackupRestoreHandler((version) => (
            mutations.run(() => restoreConfigAutoBackup(version))
        ), isExtensionUrl),
        persistence,
        createConfigPersistenceBatchHandler(persistence),
    ] as Array<BackgroundMessageHandler<TContext>>;
}
