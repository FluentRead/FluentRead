/**
 * @file src/core/edge-ai/mirrorPolicy.ts
 * 文件职责：实现端侧 AI 模型下载源的统一镜像规范化、测速缓存与优先级排序纯规则。
 * 主要内容：合并用户的自动/镜像/官方偏好、经严格 HTTPS 校验的自定义镜像地址、带 TTL 的实时延迟测速结果，以及 core/assets/mirrors.ts 中的会话级优选与降权记录，输出去重且可完整回退的下载来源列表。
 * 模块边界：本文件属于 core 纯算法层，仅处理 URL 规范化、测速快照缓存与确定性排序，不直接发起网络请求、不读写持久存储也不依赖浏览器扩展 API。
 */

import {
    detectPreferredMirrorLocale,
    isChinaPreferredLocale,
    orderMirrorUrls,
} from '@/src/core/assets/mirrors';
import type {
    EdgeMirrorId,
    EdgeMirrorProbeResult,
    EdgeMirrorSourcePreference,
} from './types';

export const EDGE_MIRROR_ORIGINS: Readonly<Record<Exclude<EdgeMirrorId, 'custom'>, string>> = Object.freeze({
    huggingface: 'https://huggingface.co',
    'hf-mirror': 'https://hf-mirror.com',
    modelscope: 'https://modelscope.cn',
});

export const EDGE_MIRROR_PROBE_TTL_MS = 10 * 60_000;

export interface RankModelDownloadOriginsOptions {
    readonly preference?: EdgeMirrorSourcePreference;
    readonly customMirrorUrl?: string;
    readonly probes?: readonly EdgeMirrorProbeResult[];
    readonly locale?: string;
    readonly now?: number;
    readonly probeTtlMs?: number;
    readonly respectSessionDemotions?: boolean;
}

let cachedProbeResults: EdgeMirrorProbeResult[] = [];

/** 严格规范化自定义模型镜像地址：仅允许 HTTPS、无认证信息、无查询串或哈希，并移除尾部斜杠。 */
export function normalizeCustomMirrorUrl(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
            return undefined;
        }
        const normalizedPath = parsed.pathname.replace(/\/+$/u, '');
        return `${parsed.origin}${normalizedPath}`;
    } catch {
        return undefined;
    }
}

export function normalizeEdgeMirrorPreference(value: unknown): EdgeMirrorSourcePreference {
    return value === 'mirror' || value === 'official' ? value : 'auto';
}

export function classifyMirrorOrigin(origin: string): EdgeMirrorId {
    if (origin === EDGE_MIRROR_ORIGINS.huggingface) return 'huggingface';
    if (origin === EDGE_MIRROR_ORIGINS['hf-mirror']) return 'hf-mirror';
    if (origin === EDGE_MIRROR_ORIGINS.modelscope) return 'modelscope';
    return 'custom';
}

export function recordMirrorProbeResults(results: readonly EdgeMirrorProbeResult[]): void {
    cachedProbeResults = results.map(item => ({...item}));
}

export function getCachedMirrorProbeResults(
    now = Date.now(),
    ttlMs = EDGE_MIRROR_PROBE_TTL_MS,
): readonly EdgeMirrorProbeResult[] {
    if (cachedProbeResults.length === 0) return [];
    return cachedProbeResults
        .filter(item => now - item.probedAt <= ttlMs)
        .map(item => ({...item}));
}

export function resetMirrorProbeResults(): void {
    cachedProbeResults = [];
}

function canonicalOriginKey(value: string): string | undefined {
    try {
        const parsed = new URL(value);
        if (parsed.protocol !== 'https:') return undefined;
        const normalizedPath = parsed.pathname.replace(/\/+$/u, '');
        return `${parsed.origin}${normalizedPath}`;
    } catch {
        return undefined;
    }
}

function isOfficialOrigin(origin: string): boolean {
    return origin === EDGE_MIRROR_ORIGINS.huggingface;
}

/**
 * 按来源偏好、自定义 HTTPS 镜像、有效 TTL 测速延迟与会话级优选/降权状态对候选下载源排序。
 * 所有有效候选源均保留在结果中以维持多源回退能力，仅调整尝试顺序。
 */
export function rankModelDownloadOrigins(
    candidates: readonly string[],
    options: RankModelDownloadOriginsOptions = {},
): string[] {
    const preference = normalizeEdgeMirrorPreference(options.preference);
    const now = options.now ?? Date.now();
    const probeTtlMs = options.probeTtlMs ?? EDGE_MIRROR_PROBE_TTL_MS;
    const customMirror = normalizeCustomMirrorUrl(options.customMirrorUrl);
    const locale = options.locale ?? detectPreferredMirrorLocale();
    const preferMirrorInAuto = isChinaPreferredLocale(locale);

    // 步骤 1：清洗并去重候选源，自定义合法 HTTPS 镜像在启用时纳入候选集合。
    const unique: string[] = [];
    const seen = new Set<string>();
    const appendUnique = (raw: string) => {
        const canonical = canonicalOriginKey(raw);
        if (!canonical || seen.has(canonical)) return;
        seen.add(canonical);
        unique.push(canonical);
    };
    if (customMirror) appendUnique(customMirror);
    for (const candidate of candidates) appendUnique(candidate);
    if (unique.length <= 1) return unique;

    // 步骤 2：先按会话级优选/降权（src/core/assets/mirrors.ts）确定会话参考顺序。
    const respectSession = options.respectSessionDemotions !== false;
    const sessionOrdered = respectSession ? orderMirrorUrls(unique) : [...unique];
    const sessionOrderIndex = new Map(sessionOrdered.map((origin, index) => [origin, index]));
    const originalOrderIndex = new Map(unique.map((origin, index) => [origin, index]));

    // 步骤 3：收集尚未过期的镜像测速结果，区分可达延迟与明确不可达源。
    const activeProbes = (options.probes ?? getCachedMirrorProbeResults(now, probeTtlMs))
        .filter(probe => Number.isFinite(probe.probedAt) && now - probe.probedAt <= probeTtlMs);
    const probeByOrigin = new Map<string, EdgeMirrorProbeResult>();
    for (const probe of activeProbes) {
        const key = canonicalOriginKey(probe.origin);
        if (key) probeByOrigin.set(key, probe);
    }

    // 步骤 4：按固定层级计算每个候选的排序键：
    //   bucket 0: 自定义镜像（非不可达）
    //   bucket 1: 偏好主组（official -> 官方；mirror -> 镜像；auto -> 按测速优先或按地区默认）
    //   bucket 2: 偏好次组（用于主组失败后回退）
    //   bucket 3: 本轮测速明确不可达或被降权后置的来源
    const score = (origin: string) => {
        const probe = probeByOrigin.get(origin);
        const unreachable = probe !== undefined && !probe.reachable;
        const latency = probe?.reachable && typeof probe.latencyMs === 'number' && Number.isFinite(probe.latencyMs)
            ? probe.latencyMs
            : Number.POSITIVE_INFINITY;
        const isCustom = customMirror !== undefined && origin === customMirror;
        const official = isOfficialOrigin(origin);

        let bucket: number;
        if (unreachable) {
            bucket = 3;
        } else if (isCustom) {
            bucket = 0;
        } else if (preference === 'official') {
            bucket = official ? 1 : 2;
        } else if (preference === 'mirror') {
            bucket = official ? 2 : 1;
        } else if (Number.isFinite(latency)) {
            bucket = 1;
        } else if (preferMirrorInAuto) {
            bucket = official ? 2 : 1;
        } else {
            bucket = official ? 1 : 2;
        }

        // 若该源在 session 中被降权导致顺序落后于原位置，在无更优实测延迟时适当后移。
        const sessionPos = sessionOrderIndex.get(origin)!;
        const originalPos = originalOrderIndex.get(origin)!;
        const sessionDemoted = respectSession && sessionPos > originalPos && !Number.isFinite(latency);
        if (sessionDemoted && bucket < 3) bucket = 3;

        return {
            origin,
            bucket,
            latency,
            sessionPos,
        };
    };

    return unique
        .map(score)
        .sort((left, right) =>
            left.bucket - right.bucket
            || left.latency - right.latency
            || left.sessionPos - right.sessionPos,
        )
        .map(item => item.origin);
}
