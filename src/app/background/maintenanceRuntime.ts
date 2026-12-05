/**
 * @file src/app/background/maintenanceRuntime.ts
 * 文件职责：把浏览器运行时能力接入后台维护任务，统一安装配置自动备份、翻译缓存清理与退役动态脚本回收生命周期。
 * 主要内容：清理已删除功能的持久注册，将 browser.alarms、当前时间、备份 store 和告警输出适配给可测试的自动备份 runtime，并继续注册缓存维护。
 * 模块边界：本文件是后台组合层，不实现注册筛选、到期算法、快照格式或缓存清理策略；具体行为分别留在相邻纯模块和 services/config。
 */
import {installTranslationCacheCleanup} from './cacheCleanup';
import {installOfficialSiteRuleMaintenance} from './officialSiteRuleRuntime';
import {vocabularyBookDb} from '@/src/features/vocabulary/repository';
import {VocabularyPersistentUndo} from '@/src/features/vocabulary/background/persistentUndo';
import {installVocabularyUndoMaintenance} from '@/src/features/vocabulary/background/undoMaintenance';
import {
    installConfigAutoBackupRuntime,
    type ConfigAutoBackupAlarmApi,
} from './configAutoBackupRuntime';
import {
    captureConfigAutoBackup,
    configAutoBackupsReady,
    getConfigAutoBackupsLastSavedAt,
    getConfigAutoBackupsSnapshot,
} from '@/src/services/config/autoBackupStore';
import {
    unregisterRetiredContentScripts,
    type RetiredContentScriptsPort,
} from './retiredContentScripts';
import {cleanupLegacyTesseractArtifacts} from '@/src/features/image-translation/services/legacyOcrCleanup';

const LEGACY_MAINTENANCE_DONE_KEY = 'fluentread:legacyMaintenanceDone:v1' as const;

interface LocalMaintenanceFlagStorage {
    get?(key: string): Promise<Record<string, unknown>>;
    set?(items: Record<string, unknown>): Promise<void>;
}

/** 一次性升级清理完成后在 storage.local 写入轻量标记，避免每次 MV3 冷启动重复扫描退役脚本与旧 OCR 缓存。 */
async function runOneTimeLegacyCleanup(
    scripting: Partial<RetiredContentScriptsPort> | undefined,
    localStorage: LocalMaintenanceFlagStorage | undefined,
): Promise<void> {
    const canPersistFlag = typeof localStorage?.get === 'function' && typeof localStorage?.set === 'function';
    if (canPersistFlag) {
        try {
            const stored = await localStorage.get!(LEGACY_MAINTENANCE_DONE_KEY);
            if (stored?.[LEGACY_MAINTENANCE_DONE_KEY] === true) return;
        } catch {
            // 读取标记失败时降级执行幂等清理。
        }
    }
    let retiredOk = true;
    if (typeof scripting?.getRegisteredContentScripts === 'function'
        && typeof scripting?.unregisterContentScripts === 'function') {
        try {
            await unregisterRetiredContentScripts(scripting as RetiredContentScriptsPort);
        } catch (error) {
            retiredOk = false;
            console.warn('[FluentRead] 清理退役动态内容脚本失败', error);
        }
    }
    await cleanupLegacyTesseractArtifacts();
    if (canPersistFlag && retiredOk) {
        try {
            await localStorage.set!({[LEGACY_MAINTENANCE_DONE_KEY]: true});
        } catch {
            // 标记写入失败不影响功能，下次唤醒仍可安全幂等重试。
        }
    }
}

/** 把浏览器 alarm/storage 适配到可独立测试的后台维护任务。 */
export function installBackgroundMaintenance(): void {
    const alarms = (browser as unknown as {alarms?: {onAlarm?: {addListener?: unknown}}}).alarms;
    if (alarms?.onAlarm) {
        installVocabularyUndoMaintenance({alarms: browser.alarms, prune: () => new VocabularyPersistentUndo(vocabularyBookDb).pruneUndo(), warn: message => console.warn(message)});
        installConfigAutoBackupRuntime({
            alarms: browser.alarms as unknown as ConfigAutoBackupAlarmApi,
            ready: configAutoBackupsReady,
            getSnapshot: getConfigAutoBackupsSnapshot,
            getLastSavedAt: getConfigAutoBackupsLastSavedAt,
            capture: (options) => captureConfigAutoBackup(options),
            now: () => Date.now(),
            warn: (message, error) => console.warn(message, error),
        });
        installTranslationCacheCleanup();
        installOfficialSiteRuleMaintenance();
    }
    const scripting = (browser as unknown as {scripting?: Partial<RetiredContentScriptsPort>}).scripting;
    const localStorage = (browser as unknown as {storage?: {local?: LocalMaintenanceFlagStorage}}).storage?.local;
    void runOneTimeLegacyCleanup(scripting, localStorage);
}
