/**
 * @file src/platform/browser-sync/auth.ts
 * 文件职责：检测浏览器原生同步（browser.storage.sync）环境可用性并构造无外部凭据的确定性本地会话。
 * 主要内容：安全探测 storage.sync 能力（Safari、userscript 或受限环境平滑降级为不可用），输出固定本地同步账号标识与支持取消信号的会话包装器。
 * 模块边界：不发起网络请求、不读取或保存 OAuth 令牌，也不读写用户业务配置。
 */
import type {CloudSyncSession} from '@/src/core/config/cloudSync';
import {BROWSER_SYNC_ACCOUNT_ID, BrowserSyncError} from './constants';

export interface BrowserSyncStorageArea {
    get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
    remove(keys: string | string[]): Promise<void>;
}

export interface BrowserSyncSession extends CloudSyncSession {
    storage: BrowserSyncStorageArea;
}

export interface BrowserSyncAuthPorts {
    storage?: BrowserSyncStorageArea | null;
    isUnsupportedEnvironment?: () => boolean;
}

const UNAVAILABLE_REASON = '当前浏览器环境不支持原生配置同步（browser.storage.sync）。';

function hasStorageArea(storage: BrowserSyncStorageArea | null | undefined): storage is BrowserSyncStorageArea {
    return Boolean(
        storage
        && typeof storage.get === 'function'
        && typeof storage.set === 'function'
        && typeof storage.remove === 'function',
    );
}

export function createBrowserSyncAuth(ports: BrowserSyncAuthPorts) {
    function availability(): {available: boolean; reason: string} {
        if (ports.isUnsupportedEnvironment?.() || !hasStorageArea(ports.storage)) {
            return {available: false, reason: UNAVAILABLE_REASON};
        }
        return {available: true, reason: ''};
    }

    async function open(_interactive = false, signal?: AbortSignal): Promise<BrowserSyncSession> {
        signal?.throwIfAborted();
        const status = availability();
        if (!status.available || !hasStorageArea(ports.storage)) {
            throw new BrowserSyncError('unavailable', status.reason);
        }
        const storage = ports.storage;
        return {
            storage,
            account: {id: BROWSER_SYNC_ACCOUNT_ID, email: ''},
            async request(operation, reqSignal) {
                reqSignal?.throwIfAborted();
                return operation('');
            },
        };
    }

    async function disconnect(): Promise<void> {}

    return {availability, open, disconnect};
}
