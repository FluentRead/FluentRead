/**
 * @file src/app/background/handlers/configPersistence.ts
 * 文件职责：在后台可信边界接收整份配置替换、字段补丁或补丁批次，规范化客户端身份与序号，并协调串行持久化和响应。
 * 主要内容：声明 persistConfig replace/patch 与 persistConfigBatch 协议及依赖，完整校验批次后逐条复用单次保存，屏蔽同客户端过期序号，共享同序号在途结果并允许失败后重试，最后返回实际提交 revision。
 * 模块边界：这里只处理跨上下文消息和保存编排，不定义 Config 字段、不直接操作 browser.storage，也不负责历史裁剪；校验、凭据拆分和存储事务由注入的配置服务承担。
 * 容量：按客户端的序号基线只保留最近若干个，且不淘汰仍有在途保存的客户端。
 */
import {isPlainRecord as isBatchPlainRecord, isRecord as isPlainRecord} from '@/src/shared/function/guards';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';

export const CONFIG_PERSIST_MESSAGE_TYPE = 'persistConfig' as const;
/** 每次页面加载都会生成新 clientId；只保留最近的序号基线，避免长寿后台无限增长。 */
export const CONFIG_PERSIST_CLIENT_SEQUENCE_LIMIT = 512;
export const CONFIG_PERSIST_BATCH_MESSAGE_TYPE = 'persistConfigBatch' as const;
export type ConfigPersistenceMode = 'replace' | 'patch';

export interface ConfigPersistenceMessage {
    type: typeof CONFIG_PERSIST_MESSAGE_TYPE;
    mode?: unknown;
    config?: unknown;
    expected?: unknown;
    clientId?: unknown;
    sequence?: unknown;
    baseRevision?: unknown;
}

export interface ConfigPersistenceBatchMessage {
    type: typeof CONFIG_PERSIST_BATCH_MESSAGE_TYPE;
    clientId?: unknown;
    patches?: unknown;
}

export interface ConfigPersistenceContext {
    sender?: {
        id?: string;
        url?: string;
        frameId?: number;
        tab?: {
            id?: number;
        };
    };
}

export interface ConfigPersistenceResponse {
    success: true;
    revision: number;
}

export interface ConfigMutationCoordinator {
    run<T>(mutation: () => Promise<T>): Promise<T>;
}

/** 所有配置写操作共用一条队列，避免恢复、导入和普通保存交叉落盘。 */
export function createConfigMutationCoordinator(): ConfigMutationCoordinator {
    let queue: Promise<unknown> = Promise.resolve();
    return {
        run<T>(mutation: () => Promise<T>): Promise<T> {
            const result = queue.then(mutation);
            queue = result.then(() => undefined, () => undefined);
            return result;
        },
    };
}

export interface ConfigPersistenceDependencies<TConfig> {
    readonly ready: Promise<void>;
    readonly getCurrentConfig: () => TConfig;
    readonly prepareConfigSaveRequest: (
        incomingConfig: Record<string, unknown>,
        currentConfig: TConfig,
        allowCredentialUpdates: boolean,
    ) => TConfig;
    readonly prepareConfigPatchRequest: (
        incomingPatch: Record<string, unknown>,
        expectedPatch: Record<string, unknown>,
        currentConfig: TConfig,
        allowCredentialUpdates: boolean,
    ) => TConfig;
    readonly saveConfig: (config: TConfig, options: {recordHistory: true}) => Promise<void>;
    readonly isExtensionUrl: (url: string) => boolean;
    readonly getCurrentRevision?: () => number;
    readonly runMutation?: ConfigMutationCoordinator['run'];
}

interface ParsedConfigPersistenceRequest {
    mode: ConfigPersistenceMode;
    config: Record<string, unknown>;
    expected?: Record<string, unknown>;
    clientId: string;
    sequence: number;
    baseRevision?: number;
    allowCredentialUpdates: boolean;
}

function hasExactKeys(record: Record<string, unknown>, expectedKeys: readonly string[]): boolean {
    const keys = Reflect.ownKeys(record);
    return keys.length === expectedKeys.length
        && keys.every((key) => typeof key === 'string' && expectedKeys.includes(key));
}

function parseConfigPersistenceBatchMessage(message: ConfigPersistenceBatchMessage): ConfigPersistenceMessage[] {
    if (!isBatchPlainRecord(message)
        || !hasExactKeys(message, ['type', 'clientId', 'patches'])
        || message.type !== CONFIG_PERSIST_BATCH_MESSAGE_TYPE) {
        throw new TypeError('配置批量保存 payload 仅允许 type、clientId 和 patches');
    }
    if (typeof message.clientId !== 'string' || !message.clientId.trim()) {
        throw new TypeError('配置批量保存 clientId 必须是非空字符串');
    }
    if (!Array.isArray(message.patches) || message.patches.length === 0 || message.patches.length > 256) {
        throw new TypeError('配置批量保存 patches 必须包含 1 至 256 个补丁');
    }

    const requests: ConfigPersistenceMessage[] = [];
    let previousSequence = 0;
    for (const patch of message.patches) {
        if (!isBatchPlainRecord(patch) || !hasExactKeys(patch, ['sequence', 'config', 'expected'])) {
            throw new TypeError('配置批量保存补丁仅允许 sequence、config 和 expected');
        }
        if (typeof patch.sequence !== 'number'
            || !Number.isSafeInteger(patch.sequence)
            || patch.sequence <= previousSequence) {
            throw new TypeError('配置批量保存 sequence 必须是严格递增的正安全整数');
        }
        if (!isBatchPlainRecord(patch.config) || !isBatchPlainRecord(patch.expected)) {
            throw new TypeError('配置批量保存 config 和 expected 必须是普通对象');
        }
        const configKeys = Reflect.ownKeys(patch.config);
        if (configKeys.length === 0
            || configKeys.some((key) => typeof key !== 'string')
            || !hasExactKeys(patch.expected, configKeys as string[])) {
            throw new TypeError('配置批量保存 config 必须非空且与 expected 字段一致');
        }
        requests.push({
            type: CONFIG_PERSIST_MESSAGE_TYPE,
            mode: 'patch',
            clientId: message.clientId,
            sequence: patch.sequence,
            config: patch.config,
            expected: patch.expected,
        });
        previousSequence = patch.sequence;
    }
    return requests;
}

/** 完整校验后按序复用单次 handler，保留同序号去重、字段 CAS 和原 sender 权限。 */
export function createConfigPersistenceBatchHandler(
    singleHandler: BackgroundMessageHandler<ConfigPersistenceContext, ConfigPersistenceMessage, ConfigPersistenceResponse>,
): BackgroundMessageHandler<ConfigPersistenceContext, ConfigPersistenceBatchMessage, ConfigPersistenceResponse> {
    return {
        type: CONFIG_PERSIST_BATCH_MESSAGE_TYPE,
        async handle(message, context) {
            const requests = parseConfigPersistenceBatchMessage(message);
            let revision = 0;
            for (const request of requests) {
                const response = await singleHandler.handle(request, context);
                revision = response.revision;
            }
            return {success: true, revision};
        },
    };
}

function fallbackClientId(sender: ConfigPersistenceContext['sender']): string {
    const senderId = sender?.id || 'legacy';
    const tabId = sender?.tab?.id ?? 'extension';
    const frameId = sender?.frameId ?? 0;
    return `${senderId}:${tabId}:${frameId}`;
}

function parseClientId(value: unknown, sender: ConfigPersistenceContext['sender']): string {
    if (value === undefined) return fallbackClientId(sender);
    if (typeof value === 'string' && value.trim()) return value;
    throw new TypeError('配置保存 clientId 必须是非空字符串');
}

function parseSequence(value: unknown): number {
    if (value === undefined) return 0;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
    throw new TypeError('配置保存 sequence 必须是非负安全整数');
}

function parseBaseRevision(value: unknown): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
    throw new TypeError('配置保存 baseRevision 必须是非负安全整数');
}

function parsePersistenceMode(value: unknown): ConfigPersistenceMode {
    if (value === undefined || value === 'replace') return 'replace';
    if (value === 'patch') return 'patch';
    throw new TypeError('配置保存 mode 必须是 replace 或 patch');
}

function parseExpectedPatch(value: unknown, mode: ConfigPersistenceMode): Record<string, unknown> | undefined {
    if (mode === 'replace') return undefined;
    if (!isPlainRecord(value)) throw new TypeError('配置 patch 缺少有效 expected');
    return value;
}

function parseConfigPersistenceMessage(
    message: ConfigPersistenceMessage,
    context: ConfigPersistenceContext,
    isExtensionUrl: (url: string) => boolean,
): ParsedConfigPersistenceRequest {
    if (!isPlainRecord(message.config)) throw new TypeError('配置保存 payload 缺少有效 config');

    // 步骤 1：clientId/sequence 是 latest-write-wins 的身份和版本边界。
    const clientId = parseClientId(message.clientId, context.sender);
    const sequence = parseSequence(message.sequence);

    // 步骤 2：只有扩展自身页面可以更新凭据；content/page 消息只能保存公开字段。
    const senderUrl = typeof context.sender?.url === 'string' ? context.sender.url : '';
    const mode = parsePersistenceMode(message.mode);
    return {
        mode,
        config: message.config,
        expected: parseExpectedPatch(message.expected, mode),
        clientId,
        sequence,
        baseRevision: parseBaseRevision(message.baseRevision),
        allowCredentialUpdates: isExtensionUrl(senderUrl),
    };
}

/** 创建配置持久化 handler；队列状态封装在 handler 实例内，避免 background 暴露全局可变状态。 */
export function createConfigPersistenceHandler<TConfig>(
    dependencies: ConfigPersistenceDependencies<TConfig>,
): BackgroundMessageHandler<ConfigPersistenceContext, ConfigPersistenceMessage, ConfigPersistenceResponse> {
    let persistQueue: Promise<void> = Promise.resolve();
    const committedSequenceByClient = new Map<string, number>();
    type ActiveRequestEntry = {
        mode: ConfigPersistenceMode;
        keys: ReadonlySet<string>;
        result: Promise<number>;
    };
    const activeRequestsByClient = new Map<string, Map<number, ActiveRequestEntry>>();
    const localCoordinator = createConfigMutationCoordinator();
    const runMutation = dependencies.runMutation || localCoordinator.run;
    const readRevision = () => dependencies.getCurrentRevision?.() ?? 0;

    function recordClientSequence(map: Map<string, number>, clientId: string, sequence: number): void {
        map.delete(clientId);
        map.set(clientId, sequence);
        if (map.size <= CONFIG_PERSIST_CLIENT_SEQUENCE_LIMIT) return;
        for (const existingClientId of map.keys()) {
            if (existingClientId === clientId || activeRequestsByClient.has(existingClientId)) continue;
            map.delete(existingClientId);
            if (map.size <= CONFIG_PERSIST_CLIENT_SEQUENCE_LIMIT) break;
        }
    }

    function findSupersedingActiveRequest(request: ParsedConfigPersistenceRequest): ActiveRequestEntry | null {
        if (!request.sequence) return null;
        const activeMap = activeRequestsByClient.get(request.clientId);
        if (!activeMap) return null;
        const patchKeys = request.mode === 'patch' ? Object.keys(request.config) : null;
        let superseding: ActiveRequestEntry | null = null;
        let supersedingSequence = request.sequence;
        for (const [sequence, entry] of activeMap) {
            if (sequence <= supersedingSequence) continue;
            if (entry.mode === 'replace' || (patchKeys && patchKeys.every((key) => entry.keys.has(key)))) {
                superseding = entry;
                supersedingSequence = sequence;
            }
        }
        return superseding;
    }

    return {
        type: CONFIG_PERSIST_MESSAGE_TYPE,
        async handle(message, context) {
            const request = parseConfigPersistenceMessage(message, context, dependencies.isExtensionUrl);
            if (request.sequence) {
                const committedSequence = committedSequenceByClient.get(request.clientId) || 0;
                if (request.sequence <= committedSequence) {
                    return {success: true, revision: readRevision()};
                }
                const active = activeRequestsByClient.get(request.clientId)?.get(request.sequence);
                if (active) {
                    return {success: true, revision: await active.result};
                }
                const superseding = findSupersedingActiveRequest(request);
                if (superseding) {
                    // 契约保留 skip-time revision：被更高序号取代的旧请求等待高序号落盘（若失败同步拒绝），
                    // 成功后仍返回跳过时刻捕获的 revision，避免将后续写入版本误报给旧请求调用方。
                    const revisionAtSkip = readRevision();
                    await superseding.result;
                    return {success: true, revision: revisionAtSkip};
                }
            }

            let activeEntry: ActiveRequestEntry | null = null;
            const releaseActiveEntry = () => {
                if (!activeEntry) return;
                const clientActive = activeRequestsByClient.get(request.clientId);
                if (clientActive?.get(request.sequence) === activeEntry) {
                    clientActive.delete(request.sequence);
                    if (clientActive.size === 0) activeRequestsByClient.delete(request.clientId);
                }
            };
            const queueTask = persistQueue.then(() => runMutation(async () => {
                try {
                    // 步骤 1：队列轮到当前请求时再判断它是否已被更新的 replace 或覆盖全部同字段的 patch 取代。
                    // 与前置快路径一致，保留 skip-time revision 契约并等待取代请求真正落盘。
                    const supersedingBeforeReady = findSupersedingActiveRequest(request);
                    if (supersedingBeforeReady) {
                        return {revision: readRevision(), awaitResult: supersedingBeforeReady.result};
                    }
                    await dependencies.ready;
                    // 水合的 await 期间同一客户端可能提交取代请求，旧请求不能写入历史或触发 CAS 冲突。
                    const supersedingAfterReady = findSupersedingActiveRequest(request);
                    if (supersedingAfterReady) {
                        return {revision: readRevision(), awaitResult: supersedingAfterReady.result};
                    }

                    const currentRevision = dependencies.getCurrentRevision?.();
                    if (request.mode === 'replace'
                        && request.baseRevision !== undefined
                        && currentRevision !== undefined
                        && request.baseRevision !== currentRevision) {
                        throw new Error(`配置已更新（当前 revision ${currentRevision}），请同步后重试`);
                    }

                    // 步骤 2：使用注入的 prepare/save 保持凭据策略、规范化和历史记录行为。
                    const currentConfig = dependencies.getCurrentConfig();
                    const prepared = request.mode === 'patch'
                        ? dependencies.prepareConfigPatchRequest(
                            request.config,
                            request.expected!,
                            currentConfig,
                            request.allowCredentialUpdates,
                        )
                        : dependencies.prepareConfigSaveRequest(
                            request.config,
                            currentConfig,
                            request.allowCredentialUpdates,
                        );
                    await dependencies.saveConfig(prepared, {recordHistory: true});
                    if (request.sequence) {
                        recordClientSequence(committedSequenceByClient, request.clientId, Math.max(
                            committedSequenceByClient.get(request.clientId) || 0,
                            request.sequence,
                        ));
                    }
                    // 必须在同一个 mutation 临界区内捕获本次提交 revision；释放队列后
                    // 其他恢复可能立刻推进全局 revision，不能把它误报成本请求的版本。
                    return {revision: readRevision()};
                } finally {
                    releaseActiveEntry();
                }
            }));
            persistQueue = queueTask.then(() => undefined, () => undefined);
            // 队列槽位在被取代时立即释放避免死锁；返回给调用方的 Promise 仍需等待高序号请求真正落盘成功。
            const persist = queueTask.then(async (outcome) => {
                if ('awaitResult' in outcome && outcome.awaitResult) {
                    await outcome.awaitResult;
                }
                return outcome.revision;
            });
            activeEntry = request.sequence
                ? {mode: request.mode, keys: new Set(Object.keys(request.config)), result: persist}
                : null;
            if (activeEntry) {
                let clientActive = activeRequestsByClient.get(request.clientId);
                if (!clientActive) {
                    clientActive = new Map();
                    activeRequestsByClient.set(request.clientId, clientActive);
                }
                clientActive.set(request.sequence, activeEntry);
            }
            try {
                const committedRevision = await persist;
                return {success: true, revision: committedRevision};
            } finally {
                releaseActiveEntry();
            }
        },
    };
}
