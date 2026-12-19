/**
 * @file src/features/full-page-translation/content/iframeBridge.ts
 * 文件职责：实现通用同标签页 iframe 翻译状态协调协议（顶层 frameId: 0 为权威状态源，子 frame 按资格校验后查询并订阅状态广播）。
 * 主要内容：提供状态与广播消息校验、`createIframeCoordinationProtocol` 顶层权威端与子 frame 订阅端工厂，兼容既有精选白名单与可选 opt-in 通用合格子 frame，并通过 generation 单调守卫隔离过期状态。
 * 模块边界：不直接访问 browser、window 或 DOM；传输端口与资格上下文由调用方注入，可在内容脚本与纯单测中无副作用运行。
 */
import {
    IFRAME_COORDINATION_BROADCAST,
    IFRAME_COORDINATION_STATE_QUERY,
    resolveEmbeddedFrameEligibility,
    type EmbeddedFrameEligibilityDecision,
    type EmbeddedFrameEligibilityInput,
} from '../embeddedFrames';

export type IframeCoordinationBroadcastKind = 'translate' | 'restore' | 'configChange';
export type IframeCoordinationEventKind = IframeCoordinationBroadcastKind | 'sync';
export type IframeCoordinationDisplayMode = 'bilingual' | 'single';

export interface IframeCoordinationState {
    active: boolean;
    targetLanguage: string;
    displayMode: IframeCoordinationDisplayMode;
    service: string;
    generation: number;
}

export interface IframeCoordinationStateQueryMessage {
    type: typeof IFRAME_COORDINATION_STATE_QUERY;
}

export interface IframeCoordinationBroadcastMessage {
    type: typeof IFRAME_COORDINATION_BROADCAST;
    kind: IframeCoordinationBroadcastKind;
    state: IframeCoordinationState;
}

export type IframeCoordinationListener = (
    state: IframeCoordinationState,
    kind: IframeCoordinationEventKind,
) => void;

export interface IframeCoordinationTopTransport {
    broadcastState(message: IframeCoordinationBroadcastMessage): Promise<void> | void;
    onQuery(listener: (message: unknown) => unknown): () => void;
}

export interface IframeCoordinationSubframeTransport {
    queryTopFrameState(): Promise<unknown>;
    onBroadcast(listener: (message: unknown) => void): () => void;
}

export interface IframeCoordinationTopOptions {
    role: 'top';
    initialState: Omit<IframeCoordinationState, 'generation'> & {generation?: number};
    transport: IframeCoordinationTopTransport;
}

export interface IframeCoordinationSubframeOptions {
    role: 'subframe';
    eligibility: EmbeddedFrameEligibilityInput;
    transport: IframeCoordinationSubframeTransport;
}

export type IframeCoordinationProtocolOptions =
    | IframeCoordinationTopOptions
    | IframeCoordinationSubframeOptions;

export interface IframeCoordinationTopController {
    readonly role: 'top';
    getState(): IframeCoordinationState;
    publish(
        kind: IframeCoordinationBroadcastKind,
        patch?: Partial<Omit<IframeCoordinationState, 'generation'>>,
    ): IframeCoordinationState;
    subscribe(listener: IframeCoordinationListener): () => void;
    dispose(): void;
}

export interface IframeCoordinationSubframeController {
    readonly role: 'subframe';
    getEligibility(): EmbeddedFrameEligibilityDecision;
    getState(): IframeCoordinationState | null;
    queryState(): Promise<IframeCoordinationState | null>;
    subscribe(listener: IframeCoordinationListener): () => void;
    dispose(): void;
}

const VALID_BROADCAST_KINDS: ReadonlySet<string> = new Set<IframeCoordinationBroadcastKind>([
    'translate',
    'restore',
    'configChange',
]);

/** 校验顶层权威翻译状态快照形状，确保不包含凭据且 generation 为非负安全整数。 */
export function isIframeCoordinationState(value: unknown): value is IframeCoordinationState {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const candidate = value as Record<string, unknown>;
    return typeof candidate.active === 'boolean'
        && typeof candidate.targetLanguage === 'string'
        && candidate.targetLanguage.length > 0
        && (candidate.displayMode === 'bilingual' || candidate.displayMode === 'single')
        && typeof candidate.service === 'string'
        && candidate.service.length > 0
        && typeof candidate.generation === 'number'
        && Number.isSafeInteger(candidate.generation)
        && candidate.generation >= 0;
}

/** 校验子 frame 向顶层发出的状态查询消息。 */
export function isIframeCoordinationStateQuery(value: unknown): value is IframeCoordinationStateQueryMessage {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    return record.type === IFRAME_COORDINATION_STATE_QUERY && Object.keys(record).length === 1;
}

/** 解析并校验同标签页状态广播消息，拒绝未知广播类型或非法状态快照。 */
export function parseIframeCoordinationBroadcast(value: unknown): IframeCoordinationBroadcastMessage | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (record.type !== IFRAME_COORDINATION_BROADCAST) return null;
    if (typeof record.kind !== 'string' || !VALID_BROADCAST_KINDS.has(record.kind)) return null;
    if (!isIframeCoordinationState(record.state)) return null;
    return {
        type: IFRAME_COORDINATION_BROADCAST,
        kind: record.kind as IframeCoordinationBroadcastKind,
        state: {
            active: record.state.active,
            targetLanguage: record.state.targetLanguage,
            displayMode: record.state.displayMode,
            service: record.state.service,
            generation: record.state.generation,
        },
    };
}

export function createIframeCoordinationProtocol(
    options: IframeCoordinationTopOptions,
): IframeCoordinationTopController;
export function createIframeCoordinationProtocol(
    options: IframeCoordinationSubframeOptions,
): IframeCoordinationSubframeController;
export function createIframeCoordinationProtocol(
    options: IframeCoordinationProtocolOptions,
): IframeCoordinationTopController | IframeCoordinationSubframeController {
    if (options.role === 'top') {
        let disposed = false;
        let state: IframeCoordinationState = {
            active: options.initialState.active,
            targetLanguage: options.initialState.targetLanguage,
            displayMode: options.initialState.displayMode,
            service: options.initialState.service,
            generation: options.initialState.generation ?? 0,
        };
        const listeners = new Set<IframeCoordinationListener>();
        const unsubscribeQuery = options.transport.onQuery((message) => {
            if (disposed || !isIframeCoordinationStateQuery(message)) return undefined;
            return {...state};
        });

        return {
            role: 'top',
            getState: () => ({...state}),
            publish(kind, patch = {}) {
                if (disposed) return {...state};
                const nextActive = kind === 'translate'
                    ? true
                    : kind === 'restore'
                        ? false
                        : (patch.active ?? state.active);
                state = {
                    active: nextActive,
                    targetLanguage: patch.targetLanguage ?? state.targetLanguage,
                    displayMode: patch.displayMode ?? state.displayMode,
                    service: patch.service ?? state.service,
                    generation: state.generation + 1,
                };
                const snapshot = {...state};
                void Promise.resolve(options.transport.broadcastState({
                    type: IFRAME_COORDINATION_BROADCAST,
                    kind,
                    state: snapshot,
                })).catch(() => undefined);
                for (const listener of [...listeners]) {
                    listener({...snapshot}, kind);
                }
                return snapshot;
            },
            subscribe(listener) {
                if (disposed) return () => undefined;
                listeners.add(listener);
                return () => { listeners.delete(listener); };
            },
            dispose() {
                if (disposed) return;
                disposed = true;
                unsubscribeQuery();
                listeners.clear();
            },
        };
    }

    const eligibility = resolveEmbeddedFrameEligibility(options.eligibility);
    let disposed = false;
    let lastState: IframeCoordinationState | null = null;
    const listeners = new Set<IframeCoordinationListener>();

    const applyState = (next: IframeCoordinationState, kind: IframeCoordinationEventKind): IframeCoordinationState => {
        if (lastState !== null && next.generation < lastState.generation) {
            return {...lastState};
        }
        lastState = {...next};
        for (const listener of [...listeners]) {
            listener({...lastState}, kind);
        }
        return {...lastState};
    };

    const unsubscribeBroadcast = eligibility.eligible
        ? options.transport.onBroadcast((message) => {
            if (disposed) return;
            const parsed = parseIframeCoordinationBroadcast(message);
            if (!parsed) return;
            applyState(parsed.state, parsed.kind);
        })
        : null;

    return {
        role: 'subframe',
        getEligibility: () => eligibility,
        getState: () => (lastState ? {...lastState} : null),
        async queryState() {
            if (disposed || !eligibility.eligible) return null;
            let raw: unknown;
            try {
                raw = await options.transport.queryTopFrameState();
            } catch {
                return null;
            }
            if (disposed || !isIframeCoordinationState(raw)) return null;
            return applyState(raw, 'sync');
        },
        subscribe(listener) {
            if (disposed || !eligibility.eligible) return () => undefined;
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            unsubscribeBroadcast?.();
            listeners.clear();
        },
    };
}
