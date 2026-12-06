/**
 * @file src/services/config/mutationClientExecution.ts
 * 文件职责：实现配置变更客户端的串行提交执行、失败回读收敛、凭据竞争合并与远程响应确认流程。
 * 主要内容：处理本地保存、远程队列化 replace/patch 提交、凭据 watch 合并、响应 revision 核验与 stale read 基线重建。
 * 模块边界：操作 ConfigMutationClientState 与注入的 ConfigMessageSender；公开 API 与快捷入口位于 mutationClient.ts。
 */
import {normalizeConfig, type Config} from '@/src/core/config/model';
import {
    extractConfigCredentials,
    mergeConfigCredentials,
    type ConfigCredentials,
} from '@/src/core/config/credentials';
import {
    createConfigPatchExpectedValues,
    mergeCredentialFields,
    prepareConfigPatchFromSnapshot,
} from '@/src/core/config/mutations';
import {getStoredConfigRevision, parseStoredConfig, serializeConfig} from './schema';
import {
    CONFIG_PERSIST_MESSAGE,
    CONFIG_STORAGE_KEY,
    type ConfigMessageResponse,
    type ConfigMessageSender,
    type ConfigMutationRequest,
    type ConfigPersistenceMode,
} from './protocol';
import {
    clearLatestRequested,
    resolveMutationCredentialOwnership,
    takeDeferredStoredConfigChange,
    type ConfigMutationClientState,
    type MutationCredentialOwnership,
} from './mutationClientState';

interface RemoteMutationContext {
    readonly mode: ConfigPersistenceMode;
    readonly sequence: number;
    readonly generation: number;
    readonly enqueuedBaseRevision: number;
    readonly predecessorRemoteSequence: number;
    readonly messageExpected: ConfigMutationRequest['messageExpected'];
    readonly sendMessage: ConfigMessageSender;
    readonly ownership: MutationCredentialOwnership;
    normalized: Config;
    messageConfig: ConfigMutationRequest['messageConfig'];
    serialized: string;
    committedRequestCredentials: ConfigCredentials;
    credentialWatchSequenceAtSend: number;
}

export async function reconcileFailedConfigRequest(state: ConfigMutationClientState): Promise<void> {
    const authority = state.authority;
    let deferred = takeDeferredStoredConfigChange(state);
    let storedValue: unknown;
    try {
        storedValue = deferred.hasValue
            ? deferred.value
            : await authority.storage.getItem<unknown>(CONFIG_STORAGE_KEY);
        // storage.getItem 期间可能又收到更新，以最后一个 watch 快照为准。
        deferred = takeDeferredStoredConfigChange(state);
    } catch (error) {
        // pending read 失败前到达的更高 revision 已经是权威结果。先解除 active
        // 所有权再消费，避免 handleStoredConfigChange 把同一快照重新 deferred。
        state.activeRequestSerialized = '';
        deferred = takeDeferredStoredConfigChange(state);
        if (deferred.hasValue) {
            storedValue = deferred.value;
            console.warn('[FluentRead] 配置保存失败后的回读失败，采用并发到达的权威快照', error);
        } else {
            // 所有调用均已等待 configReady，成功水合或安全 fallback 都已安装提交影子。
            const committedFallback = authority.committedConfig!;
            // 前驱失败时，队尾请求可能仍拥有乐观 UI；只有队列已经没有后续所有者时
            // 才回滚。请求前草稿不能反向升级成“已提交”影子。
            if (state.latestRequestedSequence === 0
                && serializeConfig(authority.config) !== serializeConfig(committedFallback)) {
                authority.publish(committedFallback);
            }
            console.warn('[FluentRead] 配置保存失败后的权威快照回读失败', error);
            return;
        }
    } finally {
        state.activeRequestSerialized = '';
    }

    const latestValue = deferred.hasValue ? deferred.value : storedValue;
    if (parseStoredConfig(latestValue)) {
        // 即使后续 patch 仍保持乐观 UI 所有权，这次回读也是失败前驱的权威
        // 提交基线；单独保存它，供队尾成功但回读失败时按字段重建。
        authority.rememberStored(latestValue);
        authority.receiveStored(latestValue);
    } else {
        const committedFallback = authority.committedConfig!;
        if (state.latestRequestedSequence === 0
            && serializeConfig(authority.config) !== serializeConfig(committedFallback)) {
            authority.publish(committedFallback);
        }
    }
}

function restoreCommittedPredecessorCredentials(state: ConfigMutationClientState, sequence: number): void {
    const authority = state.authority;
    state.pendingCredentialEdits.delete(sequence);
    if (!authority.trusted
        || state.latestRequestedSequence !== sequence
        || !authority.credentials) return;
    const restored = normalizeConfig(mergeConfigCredentials(authority.config, authority.credentials));
    if (serializeConfig(authority.config) !== serializeConfig(restored)) authority.publish(restored);
}

function mergeContextCredentialsWithAuthority(
    state: ConfigMutationClientState,
    ctx: RemoteMutationContext,
    sourceCredentials: ConfigCredentials,
): void {
    const authority = state.authority;
    ctx.committedRequestCredentials = mergeCredentialFields(
        authority.credentials!,
        sourceCredentials,
        ctx.mode === 'replace' ? ctx.ownership.replaceCredentialFields : ctx.ownership.patchCredentialFields,
        ctx.ownership.ownedCredentialTokenServices,
        ctx.ownership.ownedCredentialApiKeyServices,
        ctx.ownership.ownedCredentialSecretServices,
    );
    ctx.normalized = normalizeConfig(mergeConfigCredentials(ctx.normalized, ctx.committedRequestCredentials));
    if (ctx.mode === 'replace') ctx.messageConfig = ctx.normalized;
    ctx.serialized = serializeConfig(ctx.normalized);
    if (state.latestRequestedSequence === ctx.sequence) {
        state.latestRequestedSerialized = ctx.serialized;
    }
}

function preserveNewerCredentialWatch(state: ConfigMutationClientState, ctx: RemoteMutationContext): void {
    const authority = state.authority;
    if (!authority.trusted
        || authority.credentialRevision === ctx.credentialWatchSequenceAtSend
        || !authority.credentials) return;
    // 凭据 watch 可能在请求等待响应时到达。它是更新的基线，
    // 但当前请求显式拥有的字段仍应覆盖该基线；exact 则拥有全部字段。
    mergeContextCredentialsWithAuthority(state, ctx, ctx.committedRequestCredentials);
}

function buildCommittedMutationResult(
    state: ConfigMutationClientState,
    ctx: RemoteMutationContext,
    baseValue?: Config | null,
): Config {
    const authority = state.authority;
    if (ctx.mode === 'replace') return normalizeConfig(ctx.normalized);
    let committedBase = normalizeConfig(baseValue || authority.committedConfig!);
    if (authority.trusted) {
        committedBase = normalizeConfig(mergeConfigCredentials(committedBase, authority.credentials!));
    }
    const patched = prepareConfigPatchFromSnapshot(
        ctx.messageConfig,
        createConfigPatchExpectedValues(ctx.messageConfig as unknown as Record<string, unknown>, committedBase),
        committedBase,
        authority.trusted,
        authority.knownFields,
    );
    return normalizeConfig(mergeConfigCredentials(patched, ctx.committedRequestCredentials));
}

function recordCommittedRemoteMutation(
    state: ConfigMutationClientState,
    ctx: RemoteMutationContext,
    revision: number,
): void {
    state.lastCommittedRemoteRequestSequence = ctx.sequence;
    state.lastCommittedRemoteRequestRevision = revision;
    state.lastCommittedRemoteRequestGeneration = ctx.generation;
    state.lastCommittedRemoteRequestMode = ctx.mode;
    if (state.authority.trusted) {
        state.authority.acceptCredentials(ctx.committedRequestCredentials);
    }
}

async function handleRemoteTransportFailure(
    state: ConfigMutationClientState,
    ctx: RemoteMutationContext,
): Promise<void> {
    state.activeRequestSerialized = '';
    restoreCommittedPredecessorCredentials(state, ctx.sequence);
    if (ctx.mode === 'patch' && state.latestRequestedSequence === ctx.sequence) {
        state.requestGeneration += 1;
        clearLatestRequested(state);
        await reconcileFailedConfigRequest(state);
    } else {
        const deferred = takeDeferredStoredConfigChange(state);
        if (deferred.hasValue) state.authority.receiveStored(deferred.value);
    }
}

async function readCommittedStoredValue(
    state: ConfigMutationClientState,
    ctx: RemoteMutationContext,
    responseRevision: number,
): Promise<{handled: true} | {handled: false; storedValue: unknown}> {
    const authority = state.authority;
    let deferred = takeDeferredStoredConfigChange(state);
    if (deferred.hasValue) return {handled: false, storedValue: deferred.value};

    let storedValue: unknown;
    try {
        storedValue = await authority.storage.getItem<unknown>(CONFIG_STORAGE_KEY);
    } catch {
        state.activeRequestSerialized = '';
        deferred = takeDeferredStoredConfigChange(state);
        if (deferred.hasValue) {
            // getItem 拒绝不代表没有结果；等待期间到达的更高 revision
            // 必须进入下面统一的 revision 比较，不能遗留到下一次请求。
            return {handled: false, storedValue: deferred.value};
        }
        // 保存已经成功；读取暂时失败时至少同步本次用户快照与 revision，
        // 后续 storage.watch 仍会补齐后台保留的 canonical 字段。patch 只能
        // 叠加到最近确认的提交影子，不能采用包含失败前驱乐观字段的 normalized。
        preserveNewerCredentialWatch(state, ctx);
        authority.advanceRevision(responseRevision);
        if (ctx.mode === 'replace' && ctx.generation !== state.requestGeneration) {
            throw new Error('配置已由其他页面更新，请根据最新配置重新修改');
        }
        const committedResult = authority.rememberCommitted(buildCommittedMutationResult(state, ctx), responseRevision);
        if (state.latestRequestedSequence === ctx.sequence
            && serializeConfig(authority.config) !== serializeConfig(committedResult)) {
            authority.publish(committedResult);
        }
        recordCommittedRemoteMutation(state, ctx, responseRevision);
        return {handled: true};
    }
    deferred = takeDeferredStoredConfigChange(state);
    if (deferred.hasValue) storedValue = deferred.value;
    return {handled: false, storedValue};
}

function applyCommittedStoredValue(
    state: ConfigMutationClientState,
    ctx: RemoteMutationContext,
    responseRevision: number,
    storedValue: unknown,
): void {
    const authority = state.authority;
    state.activeRequestSerialized = '';
    preserveNewerCredentialWatch(state, ctx);

    const storedRevision = getStoredConfigRevision(storedValue);
    if (storedRevision > responseRevision) {
        authority.receiveStored(storedValue);
        throw new Error('配置已由其他页面更新，请根据最新配置重新修改');
    }
    if (storedRevision === responseRevision) {
        authority.rememberStored(storedValue, authority.trusted ? ctx.committedRequestCredentials : null);
        authority.receiveStored(storedValue, {
            confirmedRequestRevision: responseRevision,
            confirmedRequestSerialized: ctx.serialized,
            confirmedRequestSequence: ctx.sequence,
            ...(authority.trusted ? {confirmedRequestCredentials: ctx.committedRequestCredentials} : {}),
        });
    } else {
        authority.advanceRevision(responseRevision);
        const storedBase = parseStoredConfig(storedValue);
        const storedBaseConfig = storedBase
            ? normalizeConfig(mergeConfigCredentials(
                storedBase,
                authority.trusted ? ctx.committedRequestCredentials : extractConfigCredentials(authority.config),
            ))
            : null;
        // 回读可能仍停在前一个甚至更早的 revision。选择较新的已确认
        // 基线，再叠加本次已成功 patch，避免 stale read 丢掉前驱提交字段。
        const committedBase = storedBaseConfig
            && (!authority.committedConfig || storedRevision >= authority.committedRevision)
            ? storedBaseConfig
            : authority.committedConfig;
        const committedResult = authority.rememberCommitted(
            buildCommittedMutationResult(state, ctx, committedBase),
            responseRevision,
        );
        if (state.latestRequestedSequence === ctx.sequence
            && serializeConfig(authority.config) !== serializeConfig(committedResult)) {
            authority.publish(committedResult);
        }
    }
    if (ctx.mode === 'replace' && ctx.generation !== state.requestGeneration) {
        throw new Error('配置已由其他页面更新，请根据最新配置重新修改');
    }
    recordCommittedRemoteMutation(state, ctx, responseRevision);
}

async function executeQueuedRemoteMutation(
    state: ConfigMutationClientState,
    ctx: RemoteMutationContext,
): Promise<void> {
    const authority = state.authority;
    await authority.ready;
    // 远程扩展页在凭据水合失败后只有公开配置，绝不能把空 token/ak/sk 当成
    // 用户修改发给后台并清除仍安全保存的 API Key。完整重载成功前统一拒绝保存。
    if (authority.writesBlocked) {
        throw new Error('配置安全水合未完成，暂不保存；请重新加载扩展后重试');
    }
    // 外部恢复/导入导致 revision 冲突后，不能继续发送已经排队的旧整份快照。
    if (ctx.mode === 'replace' && ctx.generation !== state.requestGeneration) {
        throw new Error('配置已更新，请根据最新配置重新修改');
    }
    // replace 必须绑定入队时看到的基线，不能在排队后借用外部页面推进的
    // persistedConfigRevision。唯一允许继承的是同一 client 队列中已经确认
    // 成功的 replace 直接前驱，这样连续整份快照仍可按 revision 1 -> 2 -> 3
    // 提交，而 patch 吸收的外部字段不会成为旧 replace 的授权基线。
    const canInheritPredecessorRevision = ctx.predecessorRemoteSequence > 0
        && state.lastCommittedRemoteRequestSequence === ctx.predecessorRemoteSequence
        && state.lastCommittedRemoteRequestGeneration === ctx.generation
        && state.lastCommittedRemoteRequestMode === 'replace';
    if (authority.trusted && authority.credentials) {
        mergeContextCredentialsWithAuthority(state, ctx, ctx.committedRequestCredentials);
    }
    state.activeRequestSerialized = ctx.serialized;
    ctx.credentialWatchSequenceAtSend = authority.credentialRevision;
    const baseRevision = canInheritPredecessorRevision
        ? Math.max(ctx.enqueuedBaseRevision, state.lastCommittedRemoteRequestRevision)
        : ctx.enqueuedBaseRevision;

    let response: ConfigMessageResponse;
    try {
        response = await ctx.sendMessage({
            type: CONFIG_PERSIST_MESSAGE,
            ...(ctx.mode === 'patch' ? {mode: ctx.mode} : {}),
            // replace 发送完整 Config；patch 只发送已过滤的已知字段。runtime
            // wire schema 在后台按 mode 区分，这里的断言保持旧 sender 回调兼容。
            config: ctx.messageConfig as Config,
            ...(ctx.mode === 'patch' ? {expected: ctx.messageExpected as unknown as Config} : {}),
            clientId: state.requestClientId,
            sequence: ctx.sequence,
            baseRevision,
        });
    } catch (error) {
        await handleRemoteTransportFailure(state, ctx);
        throw error;
    }
    if (response?.success === false) {
        restoreCommittedPredecessorCredentials(state, ctx.sequence);
        state.requestGeneration += 1;
        if (state.latestRequestedSequence === ctx.sequence) clearLatestRequested(state);
        await reconcileFailedConfigRequest(state);
        throw new Error(response.error || '后台保存配置失败');
    }
    if (typeof response?.revision !== 'number'
        || !Number.isSafeInteger(response.revision)
        || response.revision < 0) {
        await handleRemoteTransportFailure(state, ctx);
        throw new Error('后台保存配置没有返回有效 revision');
    }
    const readResult = await readCommittedStoredValue(state, ctx, response.revision);
    if (!readResult.handled) {
        applyCommittedStoredValue(state, ctx, response.revision, readResult.storedValue);
    }
}

async function executeLocalConfigMutation(
    state: ConfigMutationClientState,
    mode: ConfigPersistenceMode,
    normalized: Config,
    sequence: number,
): Promise<void> {
    try {
        await state.authority.ready;
        if (state.authority.writesBlocked) {
            throw new Error('配置安全水合未完成，暂不保存；请重新加载扩展后重试');
        }
        await state.authority.save(normalized, {recordHistory: true, immediateHistory: true});
    } catch (error) {
        if (mode === 'patch' && state.latestRequestedSequence === sequence) {
            state.requestGeneration += 1;
            clearLatestRequested(state);
            await reconcileFailedConfigRequest(state);
        }
        throw error;
    } finally {
        if (state.latestRequestedSequence === sequence) clearLatestRequested(state);
    }
}

async function enqueueRemoteConfigMutation(
    state: ConfigMutationClientState,
    ctx: RemoteMutationContext,
): Promise<void> {
    const {mode, sequence, messageConfig, messageExpected, sendMessage} = ctx;
    state.pendingRemoteConfigMutations.set(sequence, {
        sender: sendMessage,
        mode,
        ...(mode === 'patch' ? {patch: {
            sequence,
            config: JSON.parse(JSON.stringify(messageConfig)),
            expected: JSON.parse(JSON.stringify(messageExpected)),
        }} : {}),
    });
    // requestQueue 只保存下方双分支归一化后的完成值；上次失败不能阻塞后续请求。
    const request = state.requestQueue.then(() => executeQueuedRemoteMutation(state, ctx));
    state.requestQueue = request.then(() => undefined, () => undefined);

    try {
        await request;
    } catch (error) {
        state.pendingCredentialEdits.delete(sequence);
        if (mode === 'patch'
            && state.latestRequestedSequence === sequence
            && serializeConfig(state.authority.config) === ctx.serialized) {
            state.requestGeneration += 1;
            clearLatestRequested(state);
            await reconcileFailedConfigRequest(state);
        }
        throw error;
    } finally {
        state.pendingCredentialEdits.delete(sequence);
        state.pendingRemoteConfigMutations.delete(sequence);
        if (state.latestRequestedSequence === sequence) clearLatestRequested(state);
    }
}

export async function requestConfigMutation(
    state: ConfigMutationClientState,
    mutation: ConfigMutationRequest,
    sendMessage?: ConfigMessageSender,
): Promise<void> {
    const authority = state.authority;
    const {mode, messageExpected, normalized, messageConfig} = mutation;
    const serialized = serializeConfig(normalized);
    const enqueuedBaseRevision = authority.revision;
    const requestedCredentials = extractConfigCredentials(normalized);
    const ownership = resolveMutationCredentialOwnership(
        authority.trusted,
        mutation,
        requestedCredentials,
        extractConfigCredentials(authority.config),
    );
    const predecessorRemoteSequence = sendMessage ? state.lastEnqueuedRemoteRequestSequence : 0;
    const sequence = ++state.requestSequence;
    // 必须在第一个 await 前登记最新请求；否则即使 configReady 已 resolved，微任务
    // 让出期间到达的旧 storage 回声也会被误当外部更新并回滚本地编辑。内容可以相同，
    // 所有权必须用 sequence 区分，不能让前一个相同快照的 finally 清掉后一个请求。
    state.latestRequestedSerialized = serialized;
    state.latestRequestedMode = mode;
    state.latestRequestedSequence = sequence;
    if (sendMessage) state.lastEnqueuedRemoteRequestSequence = sequence;
    if (sendMessage && mode === 'patch' && authority.trusted) {
        state.pendingCredentialEdits.set(sequence, {
            credentials: requestedCredentials,
            fields: ownership.patchCredentialFields,
            tokenServices: ownership.ownedCredentialTokenServices,
            apiKeyServices: ownership.ownedCredentialApiKeyServices,
        });
    }
    if (mode === 'patch' && serializeConfig(authority.config) !== serialized) authority.publish(normalized);
    if (!sendMessage) return executeLocalConfigMutation(state, mode, normalized, sequence);

    return enqueueRemoteConfigMutation(state, {
        mode,
        sequence,
        generation: state.requestGeneration,
        enqueuedBaseRevision,
        predecessorRemoteSequence,
        messageExpected,
        sendMessage,
        ownership,
        normalized,
        messageConfig,
        serialized,
        committedRequestCredentials: requestedCredentials,
        credentialWatchSequenceAtSend: 0,
    });
}
