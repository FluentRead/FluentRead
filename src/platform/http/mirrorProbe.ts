/**
 * @file src/platform/http/mirrorProbe.ts
 * 文件职责：对 Hugging Face、hf-mirror、ModelScope 及可选自定义 HTTPS 镜像执行并发、有界超时的轻量连通性与延迟测速。
 * 主要内容：以 3 秒单源超时发送无凭据、不缓存的 HEAD 探活请求（405/501 回退极小 Range GET），取消未读响应体，将结果写入 core/edge-ai/mirrorPolicy 测速缓存，并同步调用 rememberPreferredMirrorOrigin 与 demoteMirrorOrigin 驱动后续下载优选。
 * 模块边界：本文件属于 platform HTTP 边界层，只执行匿名轻量探活并更新纯镜像排序状态，不下载模型文件、不读取扩展配置存储也不渲染 UI。
 */

import {demoteMirrorOrigin, rememberPreferredMirrorOrigin} from '@/src/core/assets/mirrors';
import {
    EDGE_MIRROR_ORIGINS,
    isPublicMirrorHostname,
    normalizeCustomMirrorUrl,
    recordMirrorProbeResults,
} from '@/src/core/edge-ai/mirrorPolicy';
import type {EdgeMirrorId, EdgeMirrorProbeResult} from '@/src/core/edge-ai/types';
import {cancelUnreadResponseBody} from './runtime';

export const DEFAULT_MIRROR_PROBE_TIMEOUT_MS = 3_000;

export interface MirrorProbeTarget {
    readonly id: EdgeMirrorId;
    readonly origin: string;
    readonly probeUrl: string;
}

export interface ProbeEdgeMirrorsOptions {
    readonly customMirrorUrl?: string;
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
    readonly now?: () => number;
    readonly signal?: AbortSignal;
}

const DEFAULT_PROBE_TARGETS: readonly MirrorProbeTarget[] = [
    {id: 'huggingface', origin: EDGE_MIRROR_ORIGINS.huggingface, probeUrl: `${EDGE_MIRROR_ORIGINS.huggingface}/`},
    {id: 'hf-mirror', origin: EDGE_MIRROR_ORIGINS['hf-mirror'], probeUrl: `${EDGE_MIRROR_ORIGINS['hf-mirror']}/`},
    {id: 'modelscope', origin: EDGE_MIRROR_ORIGINS.modelscope, probeUrl: `${EDGE_MIRROR_ORIGINS.modelscope}/`},
];

/** 二次校验测速目标 URL 属于公网 HTTPS 主机，形成防 SSRF 纵深防御。 */
export function isSafeMirrorProbeUrl(url: string): boolean {
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' && isPublicMirrorHostname(parsed.hostname);
    } catch {
        return false;
    }
}

export async function probeSingleMirror(
    target: MirrorProbeTarget,
    timeoutMs: number,
    fetchImpl: typeof fetch,
    now: () => number,
    externalSignal?: AbortSignal,
): Promise<EdgeMirrorProbeResult> {
    if (!isSafeMirrorProbeUrl(target.probeUrl)) {
        return {
            id: target.id,
            origin: target.origin,
            reachable: false,
            latencyMs: null,
            probedAt: now(),
            error: 'unsafe-mirror-host',
        };
    }
    const startedAt = now();
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (externalSignal?.aborted) {
        return {
            id: target.id,
            origin: target.origin,
            reachable: false,
            latencyMs: null,
            probedAt: now(),
            error: 'aborted',
        };
    }
    externalSignal?.addEventListener('abort', onExternalAbort, {once: true});
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        let response = await fetchImpl(target.probeUrl, {
            method: 'HEAD',
            signal: controller.signal,
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            cache: 'no-store',
        });
        cancelUnreadResponseBody(response);

        if (response.status === 405 || response.status === 501) {
            response = await fetchImpl(target.probeUrl, {
                method: 'GET',
                headers: {Range: 'bytes=0-0'},
                signal: controller.signal,
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                cache: 'no-store',
            });
            cancelUnreadResponseBody(response);
        }

        const finishedAt = now();
        const reachable = response.status >= 200 && response.status < 500 && response.status !== 408 && response.status !== 429;
        return {
            id: target.id,
            origin: target.origin,
            reachable,
            latencyMs: reachable ? Math.max(1, Math.round(finishedAt - startedAt)) : null,
            statusCode: response.status,
            probedAt: finishedAt,
            ...(reachable ? {} : {error: `HTTP_${response.status}`}),
        };
    } catch (error) {
        const finishedAt = now();
        const errorText = controller.signal.aborted
            ? (externalSignal?.aborted ? 'aborted' : 'timeout')
            : (error instanceof Error ? error.message : String(error));
        return {
            id: target.id,
            origin: target.origin,
            reachable: false,
            latencyMs: null,
            probedAt: finishedAt,
            error: errorText,
        };
    } finally {
        clearTimeout(timer);
        externalSignal?.removeEventListener('abort', onExternalAbort);
    }
}

/** 并发测速全部内置镜像源及可选自定义镜像，并按延迟更新会话优选与降权表。 */
export async function probeEdgeMirrors(
    options: ProbeEdgeMirrorsOptions = {},
): Promise<EdgeMirrorProbeResult[]> {
    const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_MIRROR_PROBE_TIMEOUT_MS;
    const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const now = options.now ?? Date.now;
    const customOrigin = normalizeCustomMirrorUrl(options.customMirrorUrl);

    const targets: MirrorProbeTarget[] = [...DEFAULT_PROBE_TARGETS];
    if (customOrigin && !targets.some(target => target.origin === customOrigin)) {
        targets.push({id: 'custom', origin: customOrigin, probeUrl: `${customOrigin}/`});
    }

    const results = await Promise.all(
        targets.map(target => probeSingleMirror(target, timeoutMs, fetchImpl, now, options.signal)),
    );

    recordMirrorProbeResults(results);

    // 将可达源按延迟从慢到快写入 rememberPreferredMirrorOrigin，使最快源位于优选表首位。
    const reachableSortedSlowestFirst = results
        .filter(item => item.reachable && item.latencyMs !== null)
        .sort((left, right) => right.latencyMs! - left.latencyMs!);
    for (const item of reachableSortedSlowestFirst) {
        rememberPreferredMirrorOrigin(item.origin);
    }
    for (const item of results) {
        if (!item.reachable && item.error !== 'aborted') {
            demoteMirrorOrigin(item.origin);
        }
    }

    return results;
}
