/**
 * @file src/app/offscreen/routes/edgeAiRoutes.ts
 * 文件职责：路由 Offscreen 端侧 AI 资源中心专用的硬件能力探测、存储估算、单次汇总快照、镜像状态同步、TTS/ASR 下载取消、活动下载查询与漫画模型按资产细粒度清理消息。
 * 主要内容：导出 createEdgeAiRoutes，校验同扩展无 tab 的可信后台发送方身份，提供 EDGE_AI_PROBE_HARDWARE、EDGE_AI_ESTIMATE_STORAGE、EDGE_AI_COLLECT_OVERVIEW、EDGE_AI_SYNC_MIRROR_STATE、LOCAL_TTS_CANCEL_PREPARE、VIDEO_AI_CANCEL_PREPARE、VIDEO_AI_ACTIVE_DOWNLOADS 与 MANGA_REMOVE_MODEL_ASSET 路由，并对内置镜像源采用快速通道校验。
 * 模块边界：仅负责 Offscreen 域内消息校验与依赖派发，不直接读写浏览器缓存、不创建 Worker 也不持有硬件探测或存储状态。
 */

import {
    EDGE_MIRROR_ORIGINS,
    classifyMirrorOrigin,
    normalizeCustomMirrorUrl,
    normalizeEdgeMirrorPreference,
} from '@/src/core/edge-ai/mirrorPolicy';
import type {EdgeMirrorProbeResult} from '@/src/core/edge-ai/types';
import {
    isRecord,
    isTrustedOffscreenSender,
    respondWith,
    type EdgeAiMirrorSyncPayload,
    type OffscreenMessageDependencies,
    type OffscreenRouteHandler,
    type OffscreenRouteMap,
} from './shared';

const MANGA_ASSET_KINDS = new Set(['ocr', 'inpainting', 'segmentation', 'all']);
const BUILTIN_MIRROR_ORIGINS = new Set<string>(Object.values(EDGE_MIRROR_ORIGINS));

function normalizeProbeOrigin(value: string): string | undefined {
    const trimmed = value.trim().replace(/\/+$/u, '');
    if (BUILTIN_MIRROR_ORIGINS.has(trimmed)) return trimmed;
    return normalizeCustomMirrorUrl(trimmed);
}

function parseMirrorProbeResults(value: unknown): EdgeMirrorProbeResult[] {
    if (!Array.isArray(value)) return [];
    const results: EdgeMirrorProbeResult[] = [];
    for (const entry of value) {
        if (!isRecord(entry) || typeof entry.origin !== 'string' || typeof entry.reachable !== 'boolean') continue;
        const origin = normalizeProbeOrigin(entry.origin);
        if (!origin) continue;
        const latencyMs = typeof entry.latencyMs === 'number' && Number.isFinite(entry.latencyMs) ? entry.latencyMs : null;
        const probedAt = typeof entry.probedAt === 'number' && Number.isFinite(entry.probedAt) ? entry.probedAt : Date.now();
        results.push({
            id: classifyMirrorOrigin(origin),
            origin,
            reachable: entry.reachable,
            latencyMs,
            probedAt,
            ...(typeof entry.error === 'string' ? {error: entry.error} : {}),
        });
    }
    return results;
}

function parseMirrorSyncPayload(value: Record<string, unknown>): EdgeAiMirrorSyncPayload {
    return {
        preference: normalizeEdgeMirrorPreference(value.preference),
        customMirrorUrl: normalizeCustomMirrorUrl(value.customMirrorUrl) ?? '',
        probes: parseMirrorProbeResults(value.probes),
    };
}

export function createEdgeAiRoutes(dependencies: OffscreenMessageDependencies): OffscreenRouteMap {
    const guarded = (handler: OffscreenRouteHandler): OffscreenRouteHandler =>
        (message, sender, sendResponse) => {
            if (!isTrustedOffscreenSender(sender, dependencies.runtimeId)) {
                sendResponse({success: false, error: '端侧 AI 控制发送方无效'});
                return true;
            }
            if (!dependencies.edgeAi) {
                sendResponse({success: false, error: '端侧 AI 资源中心未启用'});
                return true;
            }
            return handler(message, sender, sendResponse);
        };

    return {
        EDGE_AI_PROBE_HARDWARE: guarded((message, _sender, sendResponse) => {
            respondWith(
                () => dependencies.edgeAi!.probeHardware(message.forceRefresh === true),
                sendResponse,
                (hardware) => ({success: true, hardware}),
            );
            return true;
        }),
        EDGE_AI_ESTIMATE_STORAGE: guarded((_message, _sender, sendResponse) => {
            respondWith(
                () => dependencies.edgeAi!.estimateStorage(),
                sendResponse,
                (estimate) => ({success: true, estimate}),
            );
            return true;
        }),
        LOCAL_TTS_CANCEL_PREPARE: guarded((_message, _sender, sendResponse) => {
            respondWith(
                async () => dependencies.edgeAi!.cancelLocalTtsPrepare(),
                sendResponse,
                (cancelled) => ({success: true, cancelled}),
            );
            return true;
        }),
        VIDEO_AI_CANCEL_PREPARE: guarded((message, _sender, sendResponse) => {
            respondWith(
                async () => dependencies.edgeAi!.cancelVideoAiPrepare(
                    typeof message.model === 'string' && message.model.trim() ? message.model.trim() : undefined,
                ),
                sendResponse,
                (cancelled) => ({success: true, cancelled}),
            );
            return true;
        }),
        VIDEO_AI_ACTIVE_DOWNLOADS: guarded((_message, _sender, sendResponse) => {
            respondWith(
                async () => dependencies.edgeAi!.getActiveVideoAiDownloads?.() ?? [],
                sendResponse,
                (downloads) => ({success: true, downloads}),
            );
            return true;
        }),
        MANGA_REMOVE_MODEL_ASSET: guarded((message, _sender, sendResponse) => {
            const kind = typeof message.kind === 'string' ? message.kind : '';
            if (!MANGA_ASSET_KINDS.has(kind)) {
                sendResponse({success: false, error: '漫画模型资产类型无效'});
                return true;
            }
            respondWith(
                () => dependencies.edgeAi!.removeMangaModelAsset(kind as 'ocr' | 'inpainting' | 'segmentation' | 'all'),
                sendResponse,
                () => ({success: true}),
            );
            return true;
        }),
        EDGE_AI_SYNC_MIRROR_STATE: guarded((message, _sender, sendResponse) => {
            respondWith(
                async () => {
                    const applyMirror = message.seedOnly === true
                        ? (dependencies.edgeAi!.seedMirrorState ?? dependencies.edgeAi!.syncMirrorState)
                        : dependencies.edgeAi!.syncMirrorState;
                    applyMirror?.(parseMirrorSyncPayload(message));
                },
                sendResponse,
                () => ({success: true}),
            );
            return true;
        }),
        EDGE_AI_COLLECT_OVERVIEW: guarded((message, _sender, sendResponse) => {
            respondWith(
                async () => {
                    const forceRefresh = message.forceRefresh === true;
                    if (isRecord(message.mirrorState)) {
                        const applyMirror = dependencies.edgeAi!.seedMirrorState ?? dependencies.edgeAi!.syncMirrorState;
                        applyMirror?.(parseMirrorSyncPayload(message.mirrorState));
                    }
                    if (dependencies.edgeAi!.collectOverview) {
                        return dependencies.edgeAi!.collectOverview({forceRefresh});
                    }
                    const [hardware, estimate, localTranslation, localOcr, localTts] = await Promise.all([
                        dependencies.edgeAi!.probeHardware(forceRefresh).catch(() => null),
                        dependencies.edgeAi!.estimateStorage().catch(() => null),
                        dependencies.localTranslation ? dependencies.localTranslation.status().catch(() => null) : Promise.resolve(null),
                        dependencies.mangaModelStatus ? dependencies.mangaModelStatus().catch(() => null) : Promise.resolve(null),
                        dependencies.localTts ? dependencies.localTts.status().catch(() => null) : Promise.resolve(null),
                    ]);
                    return {
                        hardware,
                        estimate,
                        localTranslation,
                        localOcr: isRecord(localOcr) ? localOcr : null,
                        localTts,
                    };
                },
                sendResponse,
                (overview) => ({success: true, overview}),
            );
            return true;
        }),
    };
}
