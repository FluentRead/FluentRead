/**
 * @file src/services/config/mutationClientState.ts
 * 文件职责：定义配置变更客户端的端口、运行态状态结构、延迟存储事件协调及凭据归属计算辅助函数。
 * 主要内容：封装 ConfigMutationClientState、待确认凭据覆盖、defer/accept 存储回声判定，以及 replace/patch 模式下的字段级凭据归属集合构建。
 * 模块边界：仅操作传入的客户端状态与纯配置模型；不发起网络或 runtime 消息。
 */
import type {Config} from '@/src/core/config/model';
import {
    CONFIG_CREDENTIAL_FIELDS,
    type ConfigCredentialField,
    type ConfigCredentials,
} from '@/src/core/config/credentials';
import {configPatchValuesEqual, mergeCredentialFields} from '@/src/core/config/mutations';
import type {ConfigStoragePort} from '@/src/platform/storage/configStorage';
import type {ConfigHistoryAction, ConfigHistoryState} from './history';
import type {
    ConfigMessageSender,
    ConfigMutationRequest,
    ConfigPatchBatchMessage,
    ConfigPersistenceMode,
    SaveConfigOptions,
    StoredConfigChangeOptions,
} from './protocol';

export interface ConfigClientAuthorityPort {
    readonly knownFields: ReadonlySet<string>;
    readonly config: Config;
    readonly initialized: boolean;
    readonly ready: Promise<void>;
    readonly trusted: boolean;
    readonly writesBlocked: boolean;
    readonly revision: number;
    readonly credentials: ConfigCredentials | null;
    readonly committedConfig: Config | null;
    readonly committedRevision: number;
    readonly credentialRevision: number;
    readonly storage: Pick<ConfigStoragePort, 'getItem'>;
    advanceRevision(revision: number): void;
    acceptCredentials(credentials: ConfigCredentials): void;
    publish(config: Config): void;
    rememberCommitted(config: unknown, revision?: number): Config;
    rememberStored(value: unknown, credentials?: ConfigCredentials | null): Config | null;
    receiveStored(value: unknown, options?: StoredConfigChangeOptions): void;
    save(config: Config, options: SaveConfigOptions): Promise<void>;
    incrementCount(delta: number, operationId?: string): Promise<number>;
}

export interface ConfigMutationClientPorts {
    authority: ConfigClientAuthorityPort;
    applyHistoryAction(action: ConfigHistoryAction, version?: number): Promise<ConfigHistoryState>;
}

export interface PendingRemoteConfigMutation {
    sender: ConfigMessageSender;
    mode: ConfigPersistenceMode;
    patch?: ConfigPatchBatchMessage['patches'][number];
}

export interface PendingCredentialEdit {
    credentials: ConfigCredentials;
    fields: ReadonlySet<ConfigCredentialField>;
    tokenServices: ReadonlySet<string>;
    apiKeyServices: ReadonlySet<string>;
}

export interface MutationCredentialOwnership {
    replaceCredentialFields: Set<ConfigCredentialField>;
    patchCredentialFields: Set<ConfigCredentialField>;
    ownedCredentialTokenServices: Set<string>;
    ownedCredentialApiKeyServices: Set<string>;
    ownedCredentialSecretServices: Set<string>;
}

export interface ConfigMutationClientState {
    readonly ports: ConfigMutationClientPorts;
    readonly authority: ConfigClientAuthorityPort;
    readonly requestClientId: string;
    readonly pendingCredentialEdits: Map<number, PendingCredentialEdit>;
    readonly pendingRemoteConfigMutations: Map<number, PendingRemoteConfigMutation>;
    latestRequestedSerialized: string;
    latestRequestedMode: ConfigPersistenceMode | null;
    latestRequestedSequence: number;
    requestSequence: number;
    requestGeneration: number;
    requestQueue: Promise<void>;
    lastEnqueuedRemoteRequestSequence: number;
    lastCommittedRemoteRequestSequence: number;
    lastCommittedRemoteRequestRevision: number;
    lastCommittedRemoteRequestGeneration: number;
    lastCommittedRemoteRequestMode: ConfigPersistenceMode | null;
    activeRequestSerialized: string;
    hasDeferredStoredConfigChange: boolean;
    deferredStoredConfigChange: unknown;
}

export function createConfigMutationClientState(ports: ConfigMutationClientPorts): ConfigMutationClientState {
    return {
        ports,
        authority: ports.authority,
        requestClientId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        pendingCredentialEdits: new Map(),
        pendingRemoteConfigMutations: new Map(),
        latestRequestedSerialized: '',
        latestRequestedMode: null,
        latestRequestedSequence: 0,
        requestSequence: 0,
        requestGeneration: 0,
        requestQueue: Promise.resolve(),
        lastEnqueuedRemoteRequestSequence: 0,
        lastCommittedRemoteRequestSequence: 0,
        lastCommittedRemoteRequestRevision: 0,
        lastCommittedRemoteRequestGeneration: -1,
        lastCommittedRemoteRequestMode: null,
        activeRequestSerialized: '',
        hasDeferredStoredConfigChange: false,
        deferredStoredConfigChange: undefined,
    };
}

export function clearLatestRequested(state: ConfigMutationClientState): void {
    state.latestRequestedSerialized = '';
    state.latestRequestedMode = null;
    state.latestRequestedSequence = 0;
}

export function takeDeferredStoredConfigChange(
    state: ConfigMutationClientState,
): {hasValue: boolean; value: unknown} {
    const result = {
        hasValue: state.hasDeferredStoredConfigChange,
        value: state.deferredStoredConfigChange,
    };
    state.hasDeferredStoredConfigChange = false;
    state.deferredStoredConfigChange = undefined;
    return result;
}

export function overlayPendingCredentialEdits(
    state: ConfigMutationClientState,
    credentials: ConfigCredentials,
): ConfigCredentials {
    let result = credentials;
    if (!state.latestRequestedSequence) return result;
    // 非零 latestRequestedSequence 只递增；当前 pending 项都不晚于该序号。
    for (const edit of state.pendingCredentialEdits.values()) {
        result = mergeCredentialFields(result, edit.credentials, edit.fields, edit.tokenServices, edit.apiKeyServices);
    }
    return result;
}

export function deferStoredChange(
    state: ConfigMutationClientState,
    value: unknown,
    revisionAdvanced: boolean,
    confirmed: boolean,
): boolean {
    if (!revisionAdvanced || !state.activeRequestSerialized || confirmed) return false;
    state.hasDeferredStoredConfigChange = true;
    state.deferredStoredConfigChange = value;
    return true;
}

export function acceptStoredChange(
    state: ConfigMutationClientState,
    input: {revisionAdvanced: boolean; localEcho: boolean; confirmed: boolean; serialized: string; sequence?: number},
): boolean {
    if (input.revisionAdvanced && !input.localEcho) {
        state.requestGeneration += 1;
        if (state.latestRequestedSerialized && state.latestRequestedMode === 'replace') {
            clearLatestRequested(state);
        }
    }
    if (input.confirmed && state.latestRequestedSequence > 0 && state.latestRequestedSequence !== input.sequence) return false;
    if (!input.confirmed && input.localEcho && state.latestRequestedSerialized && input.serialized !== state.latestRequestedSerialized) return false;
    if (!input.revisionAdvanced && state.latestRequestedSerialized && input.serialized !== state.latestRequestedSerialized) return false;
    return true;
}

function collectChangedServiceKeys(
    baseline: Record<string, unknown>,
    requested: Record<string, unknown>,
    explicitServices?: readonly string[],
): string[] {
    return [...new Set([...Object.keys(baseline), ...Object.keys(requested)])].filter(
        (service) => explicitServices?.includes(service) || !configPatchValuesEqual(baseline[service], requested[service]),
    );
}

export function resolveMutationCredentialOwnership(
    trusted: boolean,
    mutation: ConfigMutationRequest,
    requestedCredentials: ConfigCredentials,
    baselineCredentials: ConfigCredentials,
): MutationCredentialOwnership {
    const {mode, messageConfig, credentialIntent = 'changed-fields', importedCredentialBindings} = mutation;
    const replaceCredentialFields = new Set<ConfigCredentialField>(
        mode === 'replace' && trusted
            ? CONFIG_CREDENTIAL_FIELDS.filter((field) => (
                credentialIntent === 'exact'
                || importedCredentialBindings?.fields.includes(field)
                || (field !== 'token'
                    && (!importedCredentialBindings || (field !== 'apiKeys' && field !== 'secret'))
                    && !configPatchValuesEqual(requestedCredentials[field], baselineCredentials[field]))
            ))
            : [],
    );
    const patchCredentialFields = new Set<ConfigCredentialField>(
        mode === 'patch' && trusted
            ? CONFIG_CREDENTIAL_FIELDS.filter((field) => (
                field !== 'token'
                && field !== 'apiKeys'
                && Object.prototype.hasOwnProperty.call(messageConfig, field)
            ))
            : [],
    );
    const ownedCredentialApiKeyServices = new Set<string>(
        mode === 'patch'
            ? (trusted && Object.prototype.hasOwnProperty.call(messageConfig, 'apiKeys')
                ? collectChangedServiceKeys(baselineCredentials.apiKeys, requestedCredentials.apiKeys)
                : [])
            : (trusted && credentialIntent !== 'exact'
                ? collectChangedServiceKeys(
                    baselineCredentials.apiKeys,
                    requestedCredentials.apiKeys,
                    importedCredentialBindings?.apiKeyServices,
                )
                : []),
    );
    const ownedCredentialTokenServices = new Set<string>(
        mode === 'patch'
            ? (trusted && Object.prototype.hasOwnProperty.call(messageConfig, 'token')
                ? collectChangedServiceKeys(baselineCredentials.token, requestedCredentials.token)
                : [])
            : (trusted && credentialIntent !== 'exact'
                ? collectChangedServiceKeys(
                    baselineCredentials.token,
                    requestedCredentials.token,
                    importedCredentialBindings?.tokenServices,
                )
                : []),
    );
    const ownedCredentialSecretServices = new Set<string>(
        importedCredentialBindings
            ? [
                ...importedCredentialBindings.secretServices,
                ...new Set([...Object.keys(baselineCredentials.secret), ...Object.keys(requestedCredentials.secret)]),
            ].filter((service) => importedCredentialBindings.secretServices.includes(service)
                || !configPatchValuesEqual(baselineCredentials.secret[service], requestedCredentials.secret[service]))
            : [],
    );
    return {
        replaceCredentialFields,
        patchCredentialFields,
        ownedCredentialTokenServices,
        ownedCredentialApiKeyServices,
        ownedCredentialSecretServices,
    };
}
