/**
 * @file src/services/local-companion/router.ts
 * 文件职责：实现「Local Companion 原生算力优先 → 不可用/超时自动无感降级回浏览器端侧 WASM/WebGPU」的统一算力路由器与诚实状态快照管理。
 * 主要内容：维护能力发现 TTL 缓存与故障冷却窗口，避免伴侣离线时重复阻塞请求；按能力开关分派 NMT/Lint/OCR/LaMa/Whisper/TTS/LLM 任务，并向设置界面输出诚实的连接状态（未启用/未连接/已配对就绪/已降级回浏览器运行）、硬件标签与已发现能力列表。
 * 模块边界：跨 feature 编排层，依赖注入 client 与偏好存取端口，不直接操作浏览器存储或 DOM。
 */

import {
    LOCAL_COMPANION_CAPABILITIES,
    normalizeLocalCompanionBaseUrl,
    normalizeLocalCompanionPreferences,
    type CompanionCapabilitiesManifest,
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

export interface LocalCompanionRouter {
    getStatusSnapshot(forceProbe?: boolean): Promise<LocalCompanionStatusSnapshot>;
    testConnection(): Promise<LocalCompanionStatusSnapshot>;
    pair(code: string): Promise<LocalCompanionStatusSnapshot>;
    unpair(): Promise<LocalCompanionStatusSnapshot>;
    updatePreferences(patch: Partial<LocalCompanionPreferences>): Promise<LocalCompanionStatusSnapshot>;
    invalidateCache?(): void;
    routeCompute<T>(request: {
        readonly capability: LocalCompanionCapability;
        readonly invokeCompanion: (endpoint: string) => Promise<T>;
        readonly runBrowserFallback: () => Promise<T>;
        readonly signal?: AbortSignal;
    }): Promise<ComputeRouteOutcome<T>>;
}

const DEFAULT_CAPABILITY_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_FAILURE_COOLDOWN_MS = 10_000;
const MAX_FAILURE_COOLDOWN_MS = 120_000;

function computeCooldownMs(baseMs: number, consecutiveFailures: number): number {
    if (consecutiveFailures <= 1) return baseMs;
    if (consecutiveFailures === 2) return Math.min(MAX_FAILURE_COOLDOWN_MS, baseMs * 3);
    return Math.min(MAX_FAILURE_COOLDOWN_MS, baseMs * 12);
}

function extractDiscoveredCapabilities(manifest: CompanionCapabilitiesManifest | null): LocalCompanionCapability[] {
    if (!manifest) return [];
    return LOCAL_COMPANION_CAPABILITIES.filter(cap => Boolean(manifest.capabilities[cap]));
}

/** 创建统一 Local Companion 算力路由器，保证离线/超时/429/503 时毫秒级无感回退浏览器端侧算力。 */
export function createLocalCompanionRouter(options: LocalCompanionRouterOptions): LocalCompanionRouter {
    const cacheTtlMs = options.capabilityCacheTtlMs ?? DEFAULT_CAPABILITY_CACHE_TTL_MS;
    const baseCooldownMs = options.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS;
    const now = options.now ?? (() => Date.now());

    let cachedManifest: CompanionCapabilitiesManifest | null = null;
    let cachedBaseUrl = '';
    let cachedAt = 0;
    let inFlightManifest: {baseUrl: string; promise: Promise<CompanionCapabilitiesManifest>} | null = null;
    let cachedRawPrefs: LocalCompanionPreferences | null = null;
    let cachedPairing: {readonly paired: boolean; readonly maskedToken: string} | null = null;
    let cooldownUntil = 0;
    let consecutiveFailures = 0;
    let lastErrorCode: string | undefined;
    let lastCheckedAt: number | undefined;
    let degraded = false;

    function resetManifestCache(): void {
        cachedManifest = null;
        cachedBaseUrl = '';
        cachedAt = 0;
        inFlightManifest = null;
        cooldownUntil = 0;
        consecutiveFailures = 0;
    }

    function invalidateCache(): void {
        resetManifestCache();
        cachedRawPrefs = null;
        cachedPairing = null;
    }

    async function readRawPreferences(): Promise<LocalCompanionPreferences> {
        if (cachedRawPrefs) return cachedRawPrefs;
        const loaded = await options.prefsStore.read();
        cachedRawPrefs = loaded;
        return loaded;
    }

    async function readPairingStatus(): Promise<{readonly paired: boolean; readonly maskedToken: string}> {
        if (cachedPairing) return cachedPairing;
        const loaded = await options.client.getPairingStatus();
        cachedPairing = loaded;
        return loaded;
    }

    function recordFailure(code: string): void {
        consecutiveFailures += 1;
        lastErrorCode = code;
        lastCheckedAt = now();
        cooldownUntil = lastCheckedAt + computeCooldownMs(baseCooldownMs, consecutiveFailures);
        degraded = true;
    }

    async function loadManifest(baseUrl: string, force: boolean, signal?: AbortSignal): Promise<CompanionCapabilitiesManifest> {
        const currentTime = now();
        if (!force && cachedManifest && cachedBaseUrl === baseUrl && currentTime - cachedAt < cacheTtlMs) {
            return cachedManifest;
        }
        if (!force && inFlightManifest && inFlightManifest.baseUrl === baseUrl) {
            return inFlightManifest.promise;
        }
        const pending = options.client.discoverCapabilities(baseUrl, signal).then((manifest) => {
            cachedManifest = manifest;
            cachedBaseUrl = baseUrl;
            cachedAt = now();
            cooldownUntil = 0;
            consecutiveFailures = 0;
            degraded = false;
            lastErrorCode = undefined;
            lastCheckedAt = cachedAt;
            return manifest;
        }).finally(() => {
            if (inFlightManifest?.promise === pending) inFlightManifest = null;
        });
        inFlightManifest = {baseUrl, promise: pending};
        return pending;
    }

    async function buildSnapshot(forceProbe: boolean): Promise<LocalCompanionStatusSnapshot> {
        const preferences = normalizeLocalCompanionPreferences(await readRawPreferences());
        const pairing = await readPairingStatus();

        if (!preferences.enabled) {
            return {
                state: 'disabled',
                preferences,
                paired: pairing.paired,
                maskedToken: pairing.maskedToken,
                discoveredCapabilities: [],
            };
        }

        if (forceProbe) {
            try {
                await loadManifest(preferences.baseUrl, true);
            } catch (error) {
                const code = error instanceof LocalCompanionError ? error.code : 'unreachable';
                recordFailure(code);
                cachedManifest = null;
                degraded = pairing.paired;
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
        invalidateCache,
        async pair(code: string): Promise<LocalCompanionStatusSnapshot> {
            const preferences = normalizeLocalCompanionPreferences(await readRawPreferences());
            const result = await options.client.pair(preferences.baseUrl, code);
            cachedPairing = result;
            resetManifestCache();
            degraded = false;
            lastErrorCode = undefined;
            return buildSnapshot(true);
        },
        async unpair(): Promise<LocalCompanionStatusSnapshot> {
            const preferences = normalizeLocalCompanionPreferences(await readRawPreferences());
            await options.client.unpair(preferences.baseUrl);
            cachedPairing = {paired: false, maskedToken: ''};
            resetManifestCache();
            degraded = false;
            lastErrorCode = undefined;
            return buildSnapshot(false);
        },
        async updatePreferences(patch: Partial<LocalCompanionPreferences>): Promise<LocalCompanionStatusSnapshot> {
            const current = normalizeLocalCompanionPreferences(await readRawPreferences());
            const next = normalizeLocalCompanionPreferences({
                ...current,
                ...patch,
                routing: {
                    ...current.routing,
                    ...(patch.routing ?? {}),
                },
            });
            await options.prefsStore.write(next);
            cachedRawPrefs = next;
            if (next.baseUrl !== current.baseUrl || !next.enabled) {
                resetManifestCache();
                degraded = false;
                lastErrorCode = undefined;
            }
            return buildSnapshot(false);
        },
        async routeCompute<T>(request: {
            readonly capability: LocalCompanionCapability;
            readonly invokeCompanion: (endpoint: string) => Promise<T>;
            readonly runBrowserFallback: () => Promise<T>;
            readonly signal?: AbortSignal;
        }): Promise<ComputeRouteOutcome<T>> {
            const rawPrefs = await readRawPreferences();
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

            const pairing = await readPairingStatus();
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
                if (request.signal?.aborted) throw error;
                const code = error instanceof LocalCompanionError ? error.code : 'unreachable';
                recordFailure(code);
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
            if (!descriptor) {
                return {
                    route: 'browser-fallback',
                    result: await request.runBrowserFallback(),
                    fallbackReason: 'capability-unsupported',
                };
            }

            try {
                const result = await request.invokeCompanion(descriptor.endpoint);
                degraded = false;
                consecutiveFailures = 0;
                lastErrorCode = undefined;
                return {route: 'companion', result};
            } catch (error) {
                return handleCompanionError(error);
            }
        },
    };
}
