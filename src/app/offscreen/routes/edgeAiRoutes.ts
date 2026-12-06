/**
 * @file src/app/offscreen/routes/edgeAiRoutes.ts
 * 文件职责：路由 Offscreen 端侧 AI 资源中心专用的硬件能力探测、存储估算、TTS/ASR 下载取消与漫画模型按资产细粒度清理消息。
 * 主要内容：导出 createEdgeAiRoutes，校验同扩展无 tab 的可信后台发送方身份，提供 EDGE_AI_PROBE_HARDWARE、EDGE_AI_ESTIMATE_STORAGE、LOCAL_TTS_CANCEL_PREPARE、VIDEO_AI_CANCEL_PREPARE 与 MANGA_REMOVE_MODEL_ASSET 五条路由。
 * 模块边界：仅负责 Offscreen 域内消息校验与依赖派发，不直接读写浏览器缓存、不创建 Worker 也不持有硬件探测或存储状态。
 */

import {
    classifyMirrorOrigin,
    normalizeCustomMirrorUrl,
    normalizeEdgeMirrorPreference,
} from '@/src/core/edge-ai/mirrorPolicy';
import type {EdgeMirrorProbeResult} from '@/src/core/edge-ai/types';
import {
    isRecord,
    respondWith,
    type OffscreenMessageDependencies,
    type OffscreenRouteHandler,
    type OffscreenRouteMap,
} from './shared';

const MANGA_ASSET_KINDS = new Set(['ocr', 'inpainting', 'segmentation', 'all']);

function parseMirrorProbeResults(value: unknown): EdgeMirrorProbeResult[] {
    if (!Array.isArray(value)) return [];
    const results: EdgeMirrorProbeResult[] = [];
    for (const entry of value) {
        if (!isRecord(entry) || typeof entry.origin !== 'string' || typeof entry.reachable !== 'boolean') continue;
        const origin = normalizeCustomMirrorUrl(entry.origin);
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

export function createEdgeAiRoutes(dependencies: OffscreenMessageDependencies): OffscreenRouteMap {
    const guarded = (handler: OffscreenRouteHandler): OffscreenRouteHandler =>
        (message, sender, sendResponse) => {
            if (dependencies.runtimeId !== undefined
                && (!isRecord(sender) || sender.id !== dependencies.runtimeId || sender.tab !== undefined)) {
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
                    dependencies.edgeAi!.syncMirrorState?.({
                        preference: normalizeEdgeMirrorPreference(message.preference),
                        customMirrorUrl: normalizeCustomMirrorUrl(message.customMirrorUrl) ?? '',
                        probes: parseMirrorProbeResults(message.probes),
                    });
                },
                sendResponse,
                () => ({success: true}),
            );
            return true;
        }),
    };
}
