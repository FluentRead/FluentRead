/**
 * @file src/services/local-companion/router.ts
 * 文件职责：实现「Local Companion 原生算力优先 → 不可用/超时自动无感降级回浏览器端侧 WASM/WebGPU」的统一算力路由器与诚实状态快照管理。
 * 主要内容：维护能力发现 TTL 缓存与故障冷却窗口，避免伴侣离线时重复阻塞请求；按能力开关分派 NMT/Lint/OCR/LaMa/Whisper/TTS/LLM 任务，并向设置界面输出诚实的连接状态（未启用/未连接/已配对就绪/已降级回浏览器运行）、硬件标签与已发现能力列表。
 * 模块边界：跨 feature 编排层，依赖注入 client 与偏好存取端口，不直接操作浏览器存储或 DOM。
 */

import {
    LOCAL_COMPANION_CAPABILITIES,
    companionChatModel,
    normalizeLocalCompanionBaseUrl,
    normalizeLocalCompanionPreferences,
    type CompanionCapabilitiesManifest,
    type CompanionCapabilityDescriptor,
    type LocalCompanionCapability,
    type LocalCompanionConnectionState,
    type LocalCompanionPreferences,
} from '@/src/core/config/localCompanion';
import {LocalCompanionError, type LocalCompanionClient} from '@/src/platform/local-companion/client';

export type ComputeFallbackReason =
    | 'disabled'
    | 'unpaired'
    | 'invalid-endpoint'
    | 'capability-disabled'
    | 'capability-unsupported'
    | 'cooldown'
    | 'companion-error';

export interface ComputeRouteOutcome<T> {
    readonly route: 'companion' | 'browser' | 'browser-fallback';
    readonly result: T;
    readonly fallbackReason?: ComputeFallbackReason;
    readonly errorCode?: string;
}

export interface LocalCompanionStatusSnapshot {
    readonly state: LocalCompanionConnectionState;
    readonly preferences: LocalCompanionPreferences;
    readonly paired: boolean;
    readonly maskedToken: string;
    readonly protocolVersion?: '1.0' | '1.1';
    readonly hardware?: string;
    readonly llmModel?: string;
    readonly serviceName?: string;
    readonly serviceVersion?: string;
    readonly discoveredCapabilities: readonly LocalCompanionCapability[];
    readonly lastErrorCode?: string;
    readonly lastCheckedAt?: number;
}

export interface LocalCompanionPreferencesStore {
    read(): Promise<LocalCompanionPreferences>;
    write(next: LocalCompanionPreferences): Promise<void>;
}

export interface LocalCompanionRouterOptions {
    readonly client: LocalCompanionClient;
    readonly prefsStore: LocalCompanionPreferencesStore;
    readonly capabilityCacheTtlMs?: number;
    readonly failureCooldownMs?: number;
    readonly now?: () => number;
}

interface ComputeRequest<T> {
    readonly capability: LocalCompanionCapability;
    readonly accepts?: (descriptor: CompanionCapabilityDescriptor) => boolean;
    readonly invokeCompanion: (endpoint: string, baseUrl: string) => Promise<T>;
    readonly runBrowserFallback: () => Promise<T>;
    readonly signal?: AbortSignal;
}

export interface LocalCompanionRouter {
    getStatusSnapshot(forceProbe?: boolean): Promise<LocalCompanionStatusSnapshot>;
    testConnection(): Promise<LocalCompanionStatusSnapshot>;
    pair(code: string): Promise<LocalCompanionStatusSnapshot>;
    unpair(): Promise<LocalCompanionStatusSnapshot>;
    updatePreferences(patch: Partial<LocalCompanionPreferences>): Promise<LocalCompanionStatusSnapshot>;
    routeCompute<T>(request: ComputeRequest<T>): Promise<ComputeRouteOutcome<T>>;
}

const DEFAULT_CAPABILITY_CACHE_TTL_MS = 15_000;
const DEFAULT_FAILURE_COOLDOWN_MS = 10_000;

function extractDiscoveredCapabilities(manifest: CompanionCapabilitiesManifest | null): LocalCompanionCapability[] {
    if (!manifest) return [];
    return LOCAL_COMPANION_CAPABILITIES.filter(cap => Boolean(manifest.capabilities[cap]));
}

/** 创建统一 Local Companion 算力路由器，保证离线/超时/429/503 时毫秒级无感回退浏览器端侧算力。 */
export function createLocalCompanionRouter(options: LocalCompanionRouterOptions): LocalCompanionRouter {
    const cacheTtlMs = options.capabilityCacheTtlMs ?? DEFAULT_CAPABILITY_CACHE_TTL_MS;
    const cooldownMs = options.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS;
    const now = options.now ?? (() => Date.now());

    let cachedManifest: CompanionCapabilitiesManifest | null = null;
    let cachedBaseUrl = '';
    let cachedAt = 0;
    let cooldownUntil = 0;
    let lastErrorCode: string | undefined;
    let lastCheckedAt: number | undefined;
    let degraded = false;

    function resetCache(): void {
        cachedManifest = null;
        cachedBaseUrl = '';
        cachedAt = 0;
        cooldownUntil = 0;
    }

    async function loadManifest(baseUrl: string, force: boolean, signal?: AbortSignal): Promise<CompanionCapabilitiesManifest> {
        const currentTime = now();
        if (!force && cachedManifest && cachedBaseUrl === baseUrl && currentTime - cachedAt < cacheTtlMs) {
            return cachedManifest;
        }
        const manifest = await options.client.discoverCapabilities(baseUrl, signal);
        cachedManifest = manifest;
        cachedBaseUrl = baseUrl;
        cachedAt = now();
        cooldownUntil = 0;
        degraded = false;
        lastErrorCode = undefined;
        lastCheckedAt = cachedAt;
        return manifest;
    }

    async function buildSnapshot(forceProbe: boolean): Promise<LocalCompanionStatusSnapshot> {
        const preferences = normalizeLocalCompanionPreferences(await options.prefsStore.read());
        const pairing = await options.client.getPairingStatus();

        if (!preferences.enabled) {
            return {
                state: 'disabled',
                preferences,
                paired: pairing.paired,
                maskedToken: pairing.maskedToken,
                discoveredCapabilities: [],
            };
        }

        if (forceProbe || (pairing.paired && now() >= cooldownUntil && (!cachedManifest || now() - cachedAt >= cacheTtlMs))) {
            try {
                await loadManifest(preferences.baseUrl, true);
            } catch (error) {
                const code = error instanceof LocalCompanionError ? error.code : 'unreachable';
                lastErrorCode = code;
                lastCheckedAt = now();
                cachedManifest = null;
                degraded = pairing.paired;
                cooldownUntil = lastCheckedAt + cooldownMs;
            }
        }

        const discovered = extractDiscoveredCapabilities(cachedManifest);
        const state: LocalCompanionConnectionState = degraded
            ? 'fallback-browser'
            : cachedManifest && pairing.paired
                ? 'ready'
                : 'disconnected';

        return {
            state,
            preferences,
            paired: pairing.paired,
            maskedToken: pairing.maskedToken,
            ...(cachedManifest
                ? {
                    protocolVersion: cachedManifest.version,
                    hardware: cachedManifest.service.hardware,
                    llmModel: companionChatModel(cachedManifest.capabilities.llm),
                    serviceName: cachedManifest.service.name,
                    serviceVersion: cachedManifest.service.version,
                }
                : {}),
            discoveredCapabilities: discovered,
            ...(lastErrorCode ? {lastErrorCode} : {}),
            ...(lastCheckedAt !== undefined ? {lastCheckedAt} : {}),
        };
    }

    return {
        getStatusSnapshot(forceProbe = false): Promise<LocalCompanionStatusSnapshot> {
            return buildSnapshot(forceProbe);
        },
        testConnection(): Promise<LocalCompanionStatusSnapshot> {
            return buildSnapshot(true);
        },
        async pair(code: string): Promise<LocalCompanionStatusSnapshot> {
            const preferences = normalizeLocalCompanionPreferences(await options.prefsStore.read());
            await options.client.pair(preferences.baseUrl, code);
            resetCache();
            degraded = false;
            lastErrorCode = undefined;
            return buildSnapshot(true);
        },
        async unpair(): Promise<LocalCompanionStatusSnapshot> {
            const preferences = normalizeLocalCompanionPreferences(await options.prefsStore.read());
            await options.client.unpair(preferences.baseUrl);
            resetCache();
            degraded = false;
            lastErrorCode = undefined;
            return buildSnapshot(false);
        },
        async updatePreferences(patch: Partial<LocalCompanionPreferences>): Promise<LocalCompanionStatusSnapshot> {
            const current = normalizeLocalCompanionPreferences(await options.prefsStore.read());
            const next = normalizeLocalCompanionPreferences({
                ...current,
                ...patch,
                routing: {
                    ...current.routing,
                    ...(patch.routing ?? {}),
                },
            });
            // A pairing belongs to one loopback origin, not to every port on the machine.
            if (next.baseUrl !== current.baseUrl) await options.client.unpair(current.baseUrl);
            await options.prefsStore.write(next);
            if (next.baseUrl !== current.baseUrl || !next.enabled) {
                resetCache();
                degraded = false;
                lastErrorCode = undefined;
            }
            return buildSnapshot(false);
        },
        async routeCompute<T>(request: ComputeRequest<T>): Promise<ComputeRouteOutcome<T>> {
            const rawPrefs = await options.prefsStore.read();
            const preferences = normalizeLocalCompanionPreferences(rawPrefs);
            if (!preferences.enabled) {
                return {route: 'browser', result: await request.runBrowserFallback(), fallbackReason: 'disabled'};
            }
            if (!preferences.routing[request.capability]) {
                return {route: 'browser', result: await request.runBrowserFallback(), fallbackReason: 'capability-disabled'};
            }
            if (!normalizeLocalCompanionBaseUrl(rawPrefs.baseUrl)) {
                degraded = true;
                return {route: 'browser-fallback', result: await request.runBrowserFallback(), fallbackReason: 'invalid-endpoint'};
            }

            const pairing = await options.client.getPairingStatus();
            if (!pairing.paired) {
                return {route: 'browser-fallback', result: await request.runBrowserFallback(), fallbackReason: 'unpaired'};
            }

            if (now() < cooldownUntil) {
                degraded = true;
                return {
                    route: 'browser-fallback',
                    result: await request.runBrowserFallback(),
                    fallbackReason: 'cooldown',
                    errorCode: lastErrorCode,
                };
            }

            const handleCompanionError = async (error: unknown): Promise<ComputeRouteOutcome<T>> => {
                request.signal?.throwIfAborted();
                const code = error instanceof LocalCompanionError ? error.code : 'unreachable';
                lastErrorCode = code;
                lastCheckedAt = now();
                cooldownUntil = lastCheckedAt + cooldownMs;
                degraded = true;
                return {
                    route: 'browser-fallback',
                    result: await request.runBrowserFallback(),
                    fallbackReason: 'companion-error',
                    errorCode: code,
                };
            };

            let manifest: CompanionCapabilitiesManifest;
            try {
                manifest = await loadManifest(preferences.baseUrl, false, request.signal);
            } catch (error) {
                return handleCompanionError(error);
            }

            const descriptor = manifest.capabilities[request.capability];
            if (!descriptor || (request.accepts && !request.accepts(descriptor))) {
                return {
                    route: 'browser-fallback',
                    result: await request.runBrowserFallback(),
                    fallbackReason: 'capability-unsupported',
                };
            }

            try {
                const result = await request.invokeCompanion(descriptor.endpoint, preferences.baseUrl);
                degraded = false;
                lastErrorCode = undefined;
                return {route: 'companion', result};
            } catch (error) {
                return handleCompanionError(error);
            }
        },
    };
}
