/**
 * @file src/app/background/githubGistSyncRuntime.ts
 * 文件职责：在扩展后台装配 GitHub Gist 加密连接仓库、REST API 端口、学习资产同步、自定义 E2EE 口令仓库、定时自动同步调度与可信设置页消息处理器。
 * 主要内容：暴露连接管理（getConnection/testConnection/saveConnection/clearConnection）与共用同步/删除/口令/自动同步动作，清除连接时联动关闭自动同步并清空自定义口令，并在页签关闭或刷新时取消未完成预览。
 * 模块边界：属于后台 composition root，只装配依赖与消息边界；PAT 与端到端口令仅保存在后台加密 IndexedDB 中。
 */
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {config, configReady, prepareHydratedConfigForExport, saveConfig} from '@/src/services/config/store';
import {prepareConfigForImport} from '@/src/core/config/transfer';
import {configStorage} from '@/src/platform/storage/configStorageRuntime';
import {PersonalCorrectionRepository} from '@/src/platform/storage/personalCorrectionRepository';
import {vocabularyBook} from '@/src/features/vocabulary/repository';
import {MaterialRepository} from '@/src/features/vocabulary/materialRepository';
import {createGitHubGistConnectionStore, type GitHubGistConnectionInput} from '@/src/platform/github-gist/connection';
import {createGitHubGistApi} from '@/src/platform/github-gist/api';
import {
    GITHUB_GIST_MESSAGE_TYPE,
    GITHUB_GIST_SYNC_STATE_KEY,
    GitHubGistError,
} from '@/src/platform/github-gist/constants';
import {createGitHubGistSync} from '@/src/services/config/githubGistSync';
import {createLearningCloudSync} from '@/src/services/config/learningCloudSync';
import {createCloudPassphraseStore, type CloudPassphraseSessionStorage} from '@/src/services/config/cloudPassphraseStore';
import {
    cloudAutoSyncAlarmName,
    cloudAutoSyncClientId,
    cloudAutoSyncStateKey,
    createCloudAutoSync,
    type CloudAutoSyncAlarmApi,
} from '@/src/services/config/cloudAutoSync';
import {
    CloudSyncInvalidActionError,
    createCloudSyncHandler,
    type CloudSyncHandlerMessage,
} from './handlers/cloudSyncHandler';
import {isTrustedSettingsSender} from './handlers/trustedSettingsSender';
import type {ConfigMutationCoordinator, ConfigPersistenceContext} from './handlers/configPersistence';

export {GITHUB_GIST_MESSAGE_TYPE};

export interface GitHubGistSyncMessage extends CloudSyncHandlerMessage {
    type: typeof GITHUB_GIST_MESSAGE_TYPE;
    connection?: unknown;
    revision?: unknown;
}

export interface GitHubGistSyncHandlerExtras {
    passphrases?: ReturnType<typeof createCloudPassphraseStore>;
    autoSync?: ReturnType<typeof createCloudAutoSync>;
}

function assertConnectionObject(value: unknown): GitHubGistConnectionInput {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new CloudSyncInvalidActionError();
    }
    return value as GitHubGistConnectionInput;
}

export function createGitHubGistSyncHandler(
    service: ReturnType<typeof createGitHubGistSync>,
    trusted: (sender: ConfigPersistenceContext['sender']) => boolean,
    extras?: GitHubGistSyncHandlerExtras,
): BackgroundMessageHandler<ConfigPersistenceContext, GitHubGistSyncMessage> {
    return createCloudSyncHandler<GitHubGistSyncMessage>({
        type: GITHUB_GIST_MESSAGE_TYPE,
        service,
        trusted,
        passphrases: extras?.passphrases,
        autoSync: extras?.autoSync,
        extraActions: {
            getConnection: () => service.getConnection(),
            testConnection: (message) => service.testConnection(assertConnectionObject(message.connection)),
            saveConnection: async (message, ctx) => {
                const summary = await service.saveConnection(assertConnectionObject(message.connection), ctx.tabId, ctx.clientId);
                if (ctx.autoSync) await ctx.autoSync.notifyCredentialsUpdated();
                return summary;
            },
            clearConnection: async (message, ctx) => {
                await service.clearConnection(message.revision, ctx.tabId, ctx.clientId);
                if (ctx.autoSync) await ctx.autoSync.configure({enabled: false});
                if (ctx.passphrases) await ctx.passphrases.clear();
            },
        },
        errors: {
            untrusted: {
                success: false,
                error: 'GitHub Gist 同步仅允许从扩展设置页面操作。',
                errorKey: 'settings.githubGist.error.trusted',
            },
            invalidAction: {
                success: false,
                error: '无效的 GitHub Gist 同步操作。',
                errorKey: 'settings.githubGist.error.action',
            },
            tooLarge: {
                success: false,
                error: '同步配置过大，超出 GitHub Gist 安全大小上限。',
                errorKey: 'settings.githubGist.error.tooLarge',
            },
        },
        mapError(error) {
            if (error instanceof GitHubGistError) {
                return {
                    success: false,
                    error: error.message,
                    errorKey: `settings.githubGist.error.${error.code}`,
                    errorParams: {
                        status: error.status ?? 0,
                        ...(error.retryAfterSeconds !== undefined ? {retryAfter: error.retryAfterSeconds} : {}),
                    },
                };
            }
            return undefined;
        },
    });
}

export function createGitHubGistSyncRuntime(mutations: ConfigMutationCoordinator) {
    const sessionStorage = (browser.storage as unknown as {session?: CloudPassphraseSessionStorage}).session;
    const passphrases = createCloudPassphraseStore({
        provider: 'github-gist',
        deviceStorage: configStorage,
        sessionStorage,
    });
    const learning = createLearningCloudSync({
        vocabulary: vocabularyBook,
        personalCorrections: new PersonalCorrectionRepository(configStorage),
        materials: new MaterialRepository(),
    });
    const service = createGitHubGistSync({
        connections: createGitHubGistConnectionStore(configStorage),
        api: createGitHubGistApi((...args) => fetch(...args)),
        snapshot: prepareHydratedConfigForExport,
        async apply(value) {
            await configReady;
            const imported = prepareConfigForImport({...value, videoServiceDefaultMigrated: true}, config, {credentialMode: 'replace'});
            if (!imported) throw new Error('配置导入失败');
            imported.uiLanguageSetupCompleted = config.uiLanguageSetupCompleted;
            await saveConfig(imported, {recordHistory: true, immediateHistory: true});
        },
        runLocalMutation: operation => mutations.run(operation),
        readState: () => configStorage.getItem(GITHUB_GIST_SYNC_STATE_KEY),
        writeState: state => configStorage.setItem(GITHUB_GIST_SYNC_STATE_KEY, state),
        removeState: () => configStorage.removeItem(GITHUB_GIST_SYNC_STATE_KEY),
        now: Date.now,
        learning,
    });
    const autoSyncClientId = cloudAutoSyncClientId('github-gist');
    const autoSync = createCloudAutoSync({
        storage: configStorage,
        alarms: browser.alarms as unknown as CloudAutoSyncAlarmApi,
        alarmName: cloudAutoSyncAlarmName('github-gist'),
        stateKey: cloudAutoSyncStateKey('github-gist'),
        isAvailable: async () => Boolean(await service.getConnection()),
        resolvePassphrase: () => passphrases.resolveForSync(),
        prepare: (passphrase, includeSensitive, options) => service.prepare(passphrase, undefined, autoSyncClientId, includeSensitive, options),
        commit: (id, passphrase, direction, choices, options) => service.commit(id, passphrase, direction, choices, undefined, autoSyncClientId, options),
        cancel: id => service.cancel(id, undefined, autoSyncClientId),
        isOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false,
        now: Date.now,
    });
    const ignoreAsyncError = () => undefined;
    void autoSync.install().catch(ignoreAsyncError);
    browser.tabs.onRemoved.addListener((tabId: number) => {void service.cancelTab(tabId).catch(ignoreAsyncError);});
    browser.tabs.onUpdated.addListener((tabId: number, change: {status?: string}) => {if (change.status === 'loading') void service.cancelTab(tabId).catch(ignoreAsyncError);});
    return createGitHubGistSyncHandler(
        service,
        sender => isTrustedSettingsSender(sender, browser.runtime.id, browser.runtime.getURL('options.html')),
        {passphrases, autoSync},
    );
}
