/**
 * @file src/app/popup/popupVmClient.ts
 * 文件职责：为 Popup 提供零 Service Worker 唤醒的视图模型读取、session 实时订阅与薄补丁提交客户端（PopupPatchClient）。
 * 主要内容：优先消费 `popup-startup.js` 提前发起的 `browser.storage.session['fr_popup_vm_v1']` 读取，命中时零 IPC 完成水合；未命中、版本失配或环境无 `storage.session`（如 Safari）时回退单次 `popupBootstrap` IPC；写入时按字段级 CAS 发送既有 `persistConfig` 补丁并在页面退出时以一次性 `persistConfigBatch` 同步交接待确认补丁。
 * 模块边界：不静态导入 `services/config/store`、`cs-config-runtime` 或 `cs-shared-core`，不读写 `storage.local` 或凭据；仅在 Popup 上下文内管理轻量视图状态与补丁队列。
 */

import browser from 'webextension-polyfill';
import {
    POPUP_BOOTSTRAP_MESSAGE_TYPE,
    POPUP_PERSIST_BATCH_MESSAGE,
    POPUP_PERSIST_MESSAGE,
    POPUP_VIEW_MODEL_STORAGE_KEY,
    applyPopupPatchToViewModel,
    clonePopupViewModel,
    createDefaultPopupViewModel,
    diffPopupPatch,
    isValidPopupViewModel,
    mergeExternalPopupViewModel,
    type PopupViewModelV1,
} from '@/src/core/config/popupViewModel';

export type PopupHydrationStatus = 'loading' | 'ready' | 'blocked';

export interface PopupPatchMessage {
    type: typeof POPUP_PERSIST_MESSAGE;
    mode: 'patch';
    config: Record<string, unknown>;
    expected: Record<string, unknown>;
    clientId: string;
    sequence: number;
    baseRevision: number;
}

export interface PopupPatchBatchMessage {
    type: typeof POPUP_PERSIST_BATCH_MESSAGE;
    clientId: string;
    patches: Array<{
        sequence: number;
        config: Record<string, unknown>;
        expected: Record<string, unknown>;
    }>;
}

export interface PopupBootstrapResponse {
    success?: boolean;
    vm?: unknown;
}

export interface PopupPersistResponse {
    success?: boolean;
    error?: string;
    revision?: number;
}

export type PopupMessageSender = (message: unknown) => Promise<unknown>;

export interface PopupVmClientPorts {
    readPrestartedSessionVm?: () => Promise<unknown> | undefined;
    readSessionVm?: () => Promise<unknown>;
    subscribeSessionVm?: (listener: (nextValue: unknown) => void) => () => void;
    sendMessage: PopupMessageSender;
    getExtVersion: () => string;
    createClientId?: () => string;
}

interface PendingPopupPatch {
    sequence: number;
    changes: Record<string, unknown>;
    expected: Record<string, unknown>;
    fields: string[];
    resolve: () => void;
    reject: (error: Error) => void;
}

export interface PopupVmClient {
    readonly vm: PopupViewModelV1;
    readonly ready: Promise<void>;
    ensureReady: () => Promise<PopupViewModelV1>;
    refreshFromBootstrap: () => Promise<PopupViewModelV1 | null>;
    getHydrationStatus: () => PopupHydrationStatus;
    subscribe: (listener: (vm: PopupViewModelV1) => void) => () => void;
    requestPatch: (draft: Partial<PopupViewModelV1>, sender?: PopupMessageSender) => Promise<void>;
    handoffPendingPatches: (sender?: PopupMessageSender) => Promise<void>;
    dispose: () => void;
}

function defaultClientId(): string {
    const cryptoApi = globalThis.crypto as {randomUUID?: () => string} | undefined;
    if (typeof cryptoApi?.randomUUID === 'function') return `popup:${cryptoApi.randomUUID()}`;
    return `popup:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createPopupVmClient(ports: PopupVmClientPorts): PopupVmClient {
    const extVersion = ports.getExtVersion();
    const clientId = ports.createClientId?.() ?? defaultClientId();
    const currentVm: PopupViewModelV1 = createDefaultPopupViewModel(extVersion);
    let committedVm: PopupViewModelV1 = clonePopupViewModel(currentVm);
    let hydrationStatus: PopupHydrationStatus = 'loading';
    let readyPromise: Promise<void> | undefined;
    let baseRevision = 0;
    let sequenceCounter = 0;
    let activePatch: PendingPopupPatch | null = null;
    const queuedPatches: PendingPopupPatch[] = [];
    const listeners = new Set<(vm: PopupViewModelV1) => void>();
    let unsubscribeStorage: (() => void) | undefined;
    let disposed = false;

    const notify = (): void => {
        const snapshot = clonePopupViewModel(currentVm);
        for (const listener of [...listeners]) listener(snapshot);
    };

    const assignCurrent = (next: PopupViewModelV1): void => {
        Object.assign(currentVm, clonePopupViewModel(next));
    };

    const collectPendingFields = (): Set<string> => {
        const fields = new Set<string>();
        if (activePatch) {
            for (const field of activePatch.fields) fields.add(field);
        }
        for (const patch of queuedPatches) {
            for (const field of patch.fields) fields.add(field);
        }
        return fields;
    };

    const applyIncomingExternalVm = (raw: unknown): void => {
        if (disposed || !isValidPopupViewModel(raw, extVersion)) return;
        const merged = mergeExternalPopupViewModel(currentVm, raw, collectPendingFields());
        if (!merged) return;
        committedVm = clonePopupViewModel(raw);
        if (raw.configRev > baseRevision) baseRevision = raw.configRev;
        assignCurrent(merged);
        notify();
    };

    const ensureStorageSubscription = (): void => {
        if (unsubscribeStorage || disposed || !ports.subscribeSessionVm) return;
        try {
            unsubscribeStorage = ports.subscribeSessionVm((nextValue) => {
                applyIncomingExternalVm(nextValue);
            });
        } catch {
            // 存储监听不可用时不阻断首屏挂载。
        }
    };

    const readFromSession = async (): Promise<PopupViewModelV1 | null> => {
        try {
            const prestarted = ports.readPrestartedSessionVm?.();
            const raw = prestarted !== undefined
                ? await prestarted
                : ports.readSessionVm
                    ? await ports.readSessionVm()
                    : undefined;
            const candidate = raw && typeof raw === 'object' && POPUP_VIEW_MODEL_STORAGE_KEY in (raw as Record<string, unknown>)
                ? (raw as Record<string, unknown>)[POPUP_VIEW_MODEL_STORAGE_KEY]
                : raw;
            if (isValidPopupViewModel(candidate, extVersion)) return candidate;
        } catch {
            // session 读取异常时安全回落至单次 popupBootstrap IPC。
        }
        return null;
    };

    const readFromBootstrapIpc = async (): Promise<PopupViewModelV1> => {
        const response = await ports.sendMessage({type: POPUP_BOOTSTRAP_MESSAGE_TYPE}) as PopupBootstrapResponse | undefined;
        if (response?.success === true && isValidPopupViewModel(response.vm, extVersion)) {
            return response.vm;
        }
        throw new Error('Popup configuration is not ready');
    };

    const ensureReady = (): Promise<PopupViewModelV1> => {
        if (!readyPromise) {
            readyPromise = (async () => {
                try {
                    const vm = await readFromSession() ?? await readFromBootstrapIpc();
                    committedVm = clonePopupViewModel(vm);
                    baseRevision = vm.configRev;
                    assignCurrent(vm);
                    hydrationStatus = 'ready';
                    ensureStorageSubscription();
                    notify();
                } catch (error) {
                    hydrationStatus = 'blocked';
                    throw error instanceof Error ? error : new Error('Popup configuration is not ready');
                }
            })();
        }
        return readyPromise.then(() => clonePopupViewModel(currentVm));
    };

    const refreshFromBootstrap = async (): Promise<PopupViewModelV1 | null> => {
        if (disposed) return null;
        try {
            const vm = await readFromBootstrapIpc();
            applyIncomingExternalVm(vm);
            return clonePopupViewModel(currentVm);
        } catch {
            return null;
        }
    };

    const recomputeCurrentVm = (): void => {
        let next = clonePopupViewModel(committedVm);
        for (const patch of queuedPatches) {
            next = applyPopupPatchToViewModel(next, patch.changes);
        }
        next.configRev = Math.max(next.configRev, baseRevision);
        assignCurrent(next);
    };

    const drainQueue = (sender: PopupMessageSender): void => {
        if (activePatch || queuedPatches.length === 0) return;
        const next = queuedPatches.shift()!;
        activePatch = next;
        const message: PopupPatchMessage = {
            type: POPUP_PERSIST_MESSAGE,
            mode: 'patch',
            config: next.changes,
            expected: next.expected,
            clientId,
            sequence: next.sequence,
            baseRevision,
        };
        void Promise.resolve(sender(message)).then(
            (raw) => {
                const response = raw as PopupPersistResponse | undefined;
                activePatch = null;
                if (response?.success !== true) {
                    const error = new Error(response?.error || 'Popup configuration save failed');
                    recomputeCurrentVm();
                    notify();
                    next.reject(error);
                    drainQueue(sender);
                    return;
                }
                if (typeof response.revision === 'number' && Number.isFinite(response.revision) && response.revision > baseRevision) {
                    baseRevision = response.revision;
                    currentVm.configRev = baseRevision;
                }
                committedVm = applyPopupPatchToViewModel(committedVm, next.changes);
                committedVm.configRev = baseRevision;
                next.resolve();
                drainQueue(sender);
            },
            (error) => {
                activePatch = null;
                recomputeCurrentVm();
                notify();
                next.reject(error instanceof Error ? error : new Error('Popup configuration save failed'));
                drainQueue(sender);
            },
        );
    };

    const requestPatch = (
        draft: Partial<PopupViewModelV1>,
        sender: PopupMessageSender = ports.sendMessage,
    ): Promise<void> => {
        const diff = diffPopupPatch(currentVm, draft);
        if (!diff) return Promise.resolve();
        const sequence = ++sequenceCounter;
        assignCurrent(applyPopupPatchToViewModel(currentVm, diff.changes));
        notify();
        return new Promise<void>((resolve, reject) => {
            queuedPatches.push({
                sequence,
                changes: diff.changes,
                expected: diff.expected,
                fields: Object.keys(diff.changes),
                resolve,
                reject,
            });
            drainQueue(sender);
        });
    };

    const handoffPendingPatches = async (
        sender: PopupMessageSender = ports.sendMessage,
    ): Promise<void> => {
        const pending = [
            ...(activePatch ? [activePatch] : []),
            ...queuedPatches,
        ];
        if (pending.length === 0) return;
        const message: PopupPatchBatchMessage = {
            type: POPUP_PERSIST_BATCH_MESSAGE,
            clientId,
            patches: pending.map(item => ({
                sequence: item.sequence,
                config: item.changes,
                expected: item.expected,
            })),
        };
        await sender(message);
    };

    return {
        vm: currentVm,
        get ready() {
            return ensureReady().then(() => undefined);
        },
        ensureReady,
        refreshFromBootstrap,
        getHydrationStatus: () => hydrationStatus,
        subscribe(listener) {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        requestPatch,
        handoffPendingPatches,
        dispose() {
            disposed = true;
            unsubscribeStorage?.();
            unsubscribeStorage = undefined;
            listeners.clear();
        },
    };
}

let defaultClient: PopupVmClient | undefined;

function readGlobalPrestartedVm(): Promise<unknown> | undefined {
    const globals = globalThis as typeof globalThis & {
        __fluentReadPopupVmRead?: Promise<unknown>;
    };
    return globals.__fluentReadPopupVmRead;
}

function getDefaultPopupVmClient(): PopupVmClient {
    if (defaultClient) return defaultClient;
    defaultClient = createPopupVmClient({
        readPrestartedSessionVm: readGlobalPrestartedVm,
        readSessionVm: () => {
            const session = browser.storage?.session as {get?: (key: string) => Promise<Record<string, unknown>>} | undefined;
            return typeof session?.get === 'function' ? session.get(POPUP_VIEW_MODEL_STORAGE_KEY) : Promise.resolve(undefined);
        },
        subscribeSessionVm: (listener) => {
            const onChanged = browser.storage?.onChanged;
            if (!onChanged?.addListener) return () => {};
            const handler = (changes: Record<string, {newValue?: unknown}>, areaName: string) => {
                if (areaName !== 'session' || !(POPUP_VIEW_MODEL_STORAGE_KEY in changes)) return;
                listener(changes[POPUP_VIEW_MODEL_STORAGE_KEY]?.newValue);
            };
            onChanged.addListener(handler);
            return () => onChanged.removeListener(handler);
        },
        sendMessage: (message) => browser.runtime.sendMessage(message),
        getExtVersion: () => {
            try {
                return browser.runtime.getManifest().version || '';
            } catch {
                return '';
            }
        },
    });
    return defaultClient;
}

export function getPopupVm(): PopupViewModelV1 {
    return getDefaultPopupVmClient().vm;
}

export function ensurePopupVmReady(): Promise<PopupViewModelV1> {
    return getDefaultPopupVmClient().ensureReady();
}

export function refreshPopupVmFromBootstrap(): Promise<PopupViewModelV1 | null> {
    return getDefaultPopupVmClient().refreshFromBootstrap();
}

export function getPopupVmHydrationStatus(): PopupHydrationStatus {
    return getDefaultPopupVmClient().getHydrationStatus();
}

export function subscribePopupVm(listener: (vm: PopupViewModelV1) => void): () => void {
    return getDefaultPopupVmClient().subscribe(listener);
}

export function requestPopupPatch(
    draft: Partial<PopupViewModelV1>,
    sender?: PopupMessageSender,
): Promise<void> {
    return getDefaultPopupVmClient().requestPatch(draft, sender);
}

export function handoffPendingPopupPatches(sender?: PopupMessageSender): Promise<void> {
    return getDefaultPopupVmClient().handoffPendingPatches(sender);
}

export function disposePopupVmClient(): void {
    defaultClient?.dispose();
    defaultClient = undefined;
}
