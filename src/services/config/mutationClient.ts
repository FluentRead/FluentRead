/**
 * @file src/services/config/mutationClient.ts
 * 文件职责：独立拥有短生命周期配置客户端的提交队列、乐观字段、ACK 协调与关闭交接。
 * 主要内容：每个实例管理 sequence/generation、待确认凭据和字段补丁，保留 CAS、失败回读及旧回声隔离；存储事件由权威端交给客户端判定本地所有权。
 * 模块边界：不导入全局 store 或浏览器，不直接写入存储；权威快照、凭据与落盘由显式只读视图和提交命令端口提供，历史由独立端口执行。
 */
import {normalizeConfig} from '@/src/core/config/model';
import {getConfigImportCredentialBindings} from '@/src/core/config/transfer';
import {
    bindConfigPatchCredentialsToDestinations,
    createConfigPatch,
    createConfigPatchExpectedValues,
    prepareConfigPatchFromSnapshot,
    synchronizeLegacyTokenPatch,
} from '@/src/core/config/mutations';
import type {ConfigHistoryAction, ConfigHistoryState} from './history';
import {CONFIG_COUNT_INCREMENT_MESSAGE, parseConfigCountIncrement, parseConfigCountOperationId} from './count';
import {
    CONFIG_HISTORY_MESSAGE,
    CONFIG_PERSIST_BATCH_MESSAGE,
    type ConfigCountMessageSender,
    type ConfigHistoryMessageResponse,
    type ConfigHistoryMessageSender,
    type ConfigMessageResponse,
    type ConfigMessageSender,
    type ConfigPatchBatchMessage,
    type RequestConfigSaveOptions,
} from './protocol';
import {
    acceptStoredChange,
    createConfigMutationClientState,
    deferStoredChange,
    overlayPendingCredentialEdits,
    type ConfigMutationClientPorts,
    type ConfigMutationClientState,
} from './mutationClientState';
import {requestConfigMutation} from './mutationClientExecution';

export type {ConfigClientAuthorityPort, ConfigMutationClientPorts} from './mutationClientState';

async function requestConfigCountIncrement(
    state: ConfigMutationClientState,
    delta: number,
    sendMessage?: ConfigCountMessageSender,
    operationId?: string,
): Promise<number> {
    const normalizedDelta = parseConfigCountIncrement(delta);
    if (normalizedDelta === null) throw new TypeError('无效的翻译计数增量');
    const normalizedOperationId = parseConfigCountOperationId(operationId);
    if (normalizedOperationId === null) throw new TypeError('无效的翻译计数操作标识');
    if (!sendMessage) return state.authority.incrementCount(normalizedDelta, normalizedOperationId);

    const response = await sendMessage({
        type: CONFIG_COUNT_INCREMENT_MESSAGE,
        delta: normalizedDelta,
        operationId: normalizedOperationId,
    });
    if (response?.success === false) throw new Error(response.error || '翻译计数保存失败');
    if (typeof response?.count !== 'number') throw new Error('翻译计数保存没有返回结果');
    return response.count;
}

async function handoffPendingConfigPatches(
    state: ConfigMutationClientState,
    originalSender: ConfigMessageSender,
    batchSender: (message: ConfigPatchBatchMessage) => Promise<ConfigMessageResponse>,
): Promise<void> {
    const entries = [...state.pendingRemoteConfigMutations.entries()];
    const matching = entries.filter(([, request]) => request.sender === originalSender);
    const pending = matching.map(([, request]) => request);
    if (pending.length === 0) return;
    if (!state.authority.initialized || state.authority.writesBlocked) {
        throw new Error('配置安全水合未完成，暂不交接待保存设置');
    }
    if (entries.some(([sequence, request]) => (
        sequence < matching[matching.length - 1][0] && request.sender !== originalSender
    ))) {
        throw new Error('待保存队列包含其他发送方的前驱，不能跳过前驱交接');
    }
    if (pending.some((request) => request.mode !== 'patch')) {
        throw new Error('待保存队列包含整份替换，不能作为字段补丁交接');
    }
    if (pending.length > 256) throw new Error('待交接配置补丁超过 256 条');
    // sender 必须在首次 await 前调用，不能再依赖即将销毁页面的 requestQueue。
    const response = await batchSender({
        type: CONFIG_PERSIST_BATCH_MESSAGE,
        clientId: state.requestClientId,
        patches: pending.map((request) => JSON.parse(JSON.stringify(request.patch!))),
    });
    if (response?.success !== true) throw new Error(response?.error || '后台接管配置补丁失败');
    if (!Number.isSafeInteger(response.revision) || Number(response.revision) < 0) {
        throw new Error('后台接管配置补丁没有返回有效 revision');
    }
}

async function requestConfigSave(
    state: ConfigMutationClientState,
    value: unknown = state.authority.config,
    sendMessage?: ConfigMessageSender,
    options: RequestConfigSaveOptions = {},
): Promise<void> {
    const authority = state.authority;
    const importedCredentialBindings = getConfigImportCredentialBindings(value);
    let normalized = normalizeConfig(synchronizeLegacyTokenPatch(value));
    if (authority.initialized && authority.trusted && options.credentialIntent !== 'exact' && !importedCredentialBindings) {
        // 连接测试等普通完整 draft 与自动 patch 使用同一目的地保护；同值
        // 凭据仅在真实导入的原始 JSON 明确携带意图，或 exact 备份恢复时重绑。
        normalized = normalizeConfig(bindConfigPatchCredentialsToDestinations(
            normalized as unknown as Record<string, unknown>,
            normalizeConfig(authority.config),
            true,
        ));
    }
    return requestConfigMutation(state, {
        mode: 'replace',
        normalized,
        messageConfig: normalized,
        credentialIntent: options.credentialIntent,
        importedCredentialBindings,
    }, sendMessage);
}

async function requestConfigPatch(
    state: ConfigMutationClientState,
    value: unknown,
    sendMessage?: ConfigMessageSender,
): Promise<void> {
    const authority = state.authority;
    if (!authority.initialized) await authority.ready;
    const previousConfig = normalizeConfig(authority.config);
    const patch = bindConfigPatchCredentialsToDestinations(
        createConfigPatch(synchronizeLegacyTokenPatch(value), previousConfig, authority.trusted, authority.knownFields),
        previousConfig,
        authority.trusted,
    );
    if (Object.keys(patch).length === 0) return;
    const expected = createConfigPatchExpectedValues(patch, previousConfig);
    const normalized = prepareConfigPatchFromSnapshot(
        patch,
        expected,
        previousConfig,
        authority.trusted,
        authority.knownFields,
    );
    return requestConfigMutation(state, {
        mode: 'patch',
        normalized,
        messageConfig: patch,
        messageExpected: expected,
    }, sendMessage);
}

async function requestConfigHistoryAction(
    state: ConfigMutationClientState,
    action: ConfigHistoryAction,
    version?: number,
    sendMessage?: ConfigHistoryMessageSender,
): Promise<ConfigHistoryState> {
    if (!sendMessage) return state.ports.applyHistoryAction(action, version);

    let response: ConfigHistoryMessageResponse;
    try {
        response = await sendMessage({type: CONFIG_HISTORY_MESSAGE, action, version});
    } catch (error) {
        // 只有明确“没有后台接收端”时才允许本地兜底。后台已经返回的保存失败
        // 不能再执行一次，否则可能绕过共享 mutation 队列或造成重复恢复。
        if (!(error instanceof Error) || !error.message.includes('Receiving end')) throw error;
        return state.ports.applyHistoryAction(action, version);
    }
    if (response?.success === false) throw new Error(response.error || '配置历史操作失败');
    if (!response?.history) throw new Error('配置历史操作没有返回结果');
    return response.history;
}

export function createConfigMutationClient(ports: ConfigMutationClientPorts) {
    const state = createConfigMutationClientState(ports);
    return {
        requestConfigSave: (
            value?: unknown,
            sendMessage?: ConfigMessageSender,
            options?: RequestConfigSaveOptions,
        ) => requestConfigSave(state, value, sendMessage, options),
        requestConfigPatch: (value: unknown, sendMessage?: ConfigMessageSender) =>
            requestConfigPatch(state, value, sendMessage),
        requestConfigCountIncrement: (
            delta: number,
            sendMessage?: ConfigCountMessageSender,
            operationId?: string,
        ) => requestConfigCountIncrement(state, delta, sendMessage, operationId),
        requestConfigHistoryAction: (
            action: ConfigHistoryAction,
            version?: number,
            sendMessage?: ConfigHistoryMessageSender,
        ) => requestConfigHistoryAction(state, action, version, sendMessage),
        handoffPendingConfigPatches: (
            originalSender: ConfigMessageSender,
            batchSender: (message: ConfigPatchBatchMessage) => Promise<ConfigMessageResponse>,
        ) => handoffPendingConfigPatches(state, originalSender, batchSender),
        overlayPendingCredentialEdits: (credentials: Parameters<typeof overlayPendingCredentialEdits>[1]) =>
            overlayPendingCredentialEdits(state, credentials),
        deferStoredChange: (value: unknown, revisionAdvanced: boolean, confirmed: boolean) =>
            deferStoredChange(state, value, revisionAdvanced, confirmed),
        acceptStoredChange: (input: Parameters<typeof acceptStoredChange>[1]) =>
            acceptStoredChange(state, input),
        get queue(): Promise<void> {return state.requestQueue;},
    };
}

export type ConfigMutationClient = ReturnType<typeof createConfigMutationClient>;
