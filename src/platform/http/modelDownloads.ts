/**
 * @file src/platform/http/modelDownloads.ts
 * 文件职责：为按需模型数据下载提供地域提示、统一镜像测速优选、自定义 HTTPS 镜像、HTTP Range 断点续传校验与流式接收超时。
 * 主要内容：保留固定文件路径和版本，通过 core/edge-ai/mirrorPolicy.ts 的 rankModelDownloadOrigins 与可选 probeEdgeMirrors 合并用户偏好、自定义镜像、实时测速延迟与会话降权状态；支持断点续传（Range: bytes=N-、If-Range/ETag/Last-Modified、206 Content-Range 严格校验、服务端忽略 Range 返回 200 时通知调用方安全回退全量重下及 416 回退下一镜像）；连接、断流和整体等待都有独立墙钟边界，失败切换来源，取消与磁盘不足立即结束；流式接收不构造整份模型缓冲区，每次读取独立释放取消监听，并回报实际字节、详细分片元数据与安全来源状态。
 * 模块边界：只下载模型数据，不执行远程 JS/WASM、不处理用户文本或凭据；语言仅影响尝试顺序，不推断实际所在地。
 */
import type {ModelDownloadStatus} from '@/src/core/download/progress';
import {
    EDGE_MIRROR_ORIGINS,
    normalizeCustomMirrorUrl,
    normalizeEdgeMirrorPreference,
    rankModelDownloadOrigins,
} from '@/src/core/edge-ai/mirrorPolicy';
import {probeEdgeMirrors} from './mirrorProbe';
import {cancelUnreadResponseBody} from './runtime';
export type ModelSourcePreference = 'auto' | 'official' | 'mirror';
const OFFICIAL = EDGE_MIRROR_ORIGINS.huggingface;
const MIRRORS = [EDGE_MIRROR_ORIGINS['hf-mirror']];

let sharedMirrorPreference: ModelSourcePreference = 'auto';
let sharedCustomMirrorUrl = '';

export interface ParsedContentRange {
    readonly start: number;
    readonly end: number;
    readonly total: number;
}

export interface ModelDownloadResumeOptions {
    /** 已有连续前缀字节数（大于 0 时发送 `Range: bytes=offset-`）。 */
    readonly offset: number;
    /** 已知目标文件总字节数；提供时与 206 Content-Range 总长或 200 Content-Length 严格比对。 */
    readonly expectedTotalBytes?: number;
    /** 上次分片记录的 ETag；强 ETag 会附带 `If-Range` 并在 206 响应头中核验未变更。 */
    readonly etag?: string;
    /** 上次分片记录的 Last-Modified；无强 ETag 时作为 `If-Range` 验证器。 */
    readonly lastModified?: string;
    /** 当服务端忽略 Range 或资源变更返回 200 OK 全量响应时，在流出字节前通知调用方清空旧前缀。 */
    readonly onResetToFull?: (info: {
        readonly source: string;
        readonly reason: 'server-ignored-range' | 'validator-mismatch';
        readonly total?: number;
    }) => void | Promise<void>;
}

export interface ModelDownloadChunkMeta {
    readonly resumed: boolean;
    readonly offset: number;
    readonly total?: number;
    readonly etag?: string;
    readonly lastModified?: string;
}

export interface ModelDownloadProgressDetail {
    readonly source: ModelDownloadStatus['source'];
    readonly attempt: number;
    readonly attempts: number;
    readonly loaded: number;
    readonly total?: number;
    readonly resumed: boolean;
    readonly offset: number;
    readonly etag?: string;
}

/** 解析标准 HTTP `Content-Range: bytes start-end/total` 头；拒绝非法单位、通配总量或越界区间。 */
export function parseContentRangeHeader(header: string | null | undefined): ParsedContentRange | null {
    if (!header) return null;
    const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/iu.exec(header.trim());
    if (!match) return null;
    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = Number(match[3]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total) || end < start || total <= end) {
        return null;
    }
    return {start, end, total};
}

function extractStrongEtag(etag: string | null | undefined): string | undefined {
    if (!etag) return undefined;
    const trimmed = etag.trim();
    if (!trimmed || /^W\//iu.test(trimmed)) return undefined;
    return trimmed;
}

/** 更新进程内共享的模型下载镜像偏好与自定义镜像，使 OCR、TTS、ASR 与信息高亮共用同一优选策略。 */
export function setSharedModelMirrorPreferences(options: {
    preference?: ModelSourcePreference;
    customMirrorUrl?: string;
}): void {
    if (options.preference !== undefined) {
        sharedMirrorPreference = normalizeEdgeMirrorPreference(options.preference);
    }
    if (options.customMirrorUrl !== undefined) {
        sharedCustomMirrorUrl = normalizeCustomMirrorUrl(options.customMirrorUrl) ?? '';
    }
}

export function getSharedModelMirrorPreferences(): {
    preference: ModelSourcePreference;
    customMirrorUrl: string;
} {
    return {
        preference: sharedMirrorPreference,
        customMirrorUrl: sharedCustomMirrorUrl,
    };
}

export function resetSharedModelMirrorPreferences(): void {
    sharedMirrorPreference = 'auto';
    sharedCustomMirrorUrl = '';
}

export function huggingFaceDownloadOrigins(
    preference?: ModelSourcePreference,
    customMirrorUrl?: string,
): string[] {
    const resolvedPreference = preference ?? sharedMirrorPreference;
    const resolvedCustomMirror = customMirrorUrl !== undefined
        ? normalizeCustomMirrorUrl(customMirrorUrl)
        : normalizeCustomMirrorUrl(sharedCustomMirrorUrl);
    const language = typeof navigator === 'undefined' ? '' : navigator.language;
    const preferMirror = resolvedPreference === 'mirror'
        || (resolvedPreference === 'auto' && /^zh(?:$|-CN|-Hans)/iu.test(language));
    const base = preferMirror ? [...MIRRORS, OFFICIAL] : [OFFICIAL, ...MIRRORS];
    return rankModelDownloadOrigins(base, {
        preference: resolvedPreference,
        customMirrorUrl: resolvedCustomMirror,
        locale: language,
    });
}

export function modelDownloadSources(
    url: string,
    preference?: ModelSourcePreference,
    customMirrorUrl?: string,
): string[] {
    const resolvedPreference = preference ?? sharedMirrorPreference;
    const resolvedCustomMirror = customMirrorUrl !== undefined
        ? normalizeCustomMirrorUrl(customMirrorUrl)
        : normalizeCustomMirrorUrl(sharedCustomMirrorUrl);
    const parsed = new URL(url);
    if (parsed.origin === OFFICIAL) {
        return huggingFaceDownloadOrigins(resolvedPreference, resolvedCustomMirror)
            .map(origin => origin + parsed.pathname + parsed.search);
    }
    if (parsed.origin === EDGE_MIRROR_ORIGINS.modelscope && parsed.pathname.startsWith('/models/')) {
        // 仅现有公开 Whisper 仓库在这两个平台使用相同仓库名、分支和文件清单。
        if (/^\/models\/onnx-community\/whisper-(?:tiny|base|small)\/resolve\/master\//u.test(parsed.pathname)) {
            const hfPath = parsed.pathname.slice('/models'.length).replace('/resolve/master/', '/resolve/main/');
            const language = typeof navigator === 'undefined' ? '' : navigator.language;
            const preferMirror = resolvedPreference === 'mirror'
                || (resolvedPreference === 'auto' && /^zh(?:$|-CN|-Hans)/iu.test(language));
            const baseOrigins = preferMirror
                ? [EDGE_MIRROR_ORIGINS.modelscope, ...MIRRORS, OFFICIAL]
                : [OFFICIAL, ...MIRRORS, EDGE_MIRROR_ORIGINS.modelscope];
            const rankedOrigins = rankModelDownloadOrigins(baseOrigins, {
                preference: resolvedPreference,
                customMirrorUrl: resolvedCustomMirror,
                locale: language,
            });
            return rankedOrigins.map(origin =>
                origin === EDGE_MIRROR_ORIGINS.modelscope
                    ? url
                    : origin + hfPath + parsed.search,
            );
        }
    }
    return [url];
}

/** 历史已缓存来源仅作精确资格校验；旧 .net 永不重新进入网络下载列表。 */
export function isModelCacheSource(canonicalUrl: string, source: unknown): boolean {
    if (typeof source !== 'string') return false;
    return modelDownloadSources(canonicalUrl).includes(source)
        || canonicalUrl.startsWith(`${OFFICIAL}/`) && source === `https://hf-mirror.net${canonicalUrl.slice(OFFICIAL.length)}`;
}

/** 单次多文件下载任务内的镜像记忆：某源失败后后续文件自动后置该源，成功源优先尝试，不污染全局偏好。 */
export interface ModelDownloadSessionMemory {
    preferredOrigin?: string;
    demotedOrigins: Set<string>;
}

export function createModelDownloadSessionMemory(): ModelDownloadSessionMemory {
    return {demotedOrigins: new Set()};
}

function orderSourcesWithSessionMemory(sources: readonly string[], memory?: ModelDownloadSessionMemory): string[] {
    if (!memory || sources.length <= 1 || (!memory.preferredOrigin && memory.demotedOrigins.size === 0)) {
        return [...sources];
    }
    const rank = (source: string): number => {
        const origin = new URL(source).origin;
        if (memory.preferredOrigin === origin) return 0;
        if (memory.demotedOrigins.has(origin)) return 2;
        return 1;
    };
    return sources
        .map((source, index) => ({source, index, priority: rank(source)}))
        .sort((left, right) => left.priority - right.priority || left.index - right.index)
        .map(item => item.source);
}

function buildCandidateSourceList(
    url: string,
    options: {
        preference?: ModelSourcePreference;
        customMirrorUrl?: string;
        candidateUrls?: readonly string[];
        sessionMemory?: ModelDownloadSessionMemory;
    },
): string[] {
    const base = options.candidateUrls?.length
        ? [...new Set(options.candidateUrls)]
        : modelDownloadSources(url, options.preference, options.customMirrorUrl);
    return orderSourcesWithSessionMemory(base, options.sessionMemory);
}

/** consume 必须在响应体完全接收并校验/写入后完成，才能将一次来源尝试视为成功。 */
export async function withModelDownload<T>(
    url: string,
    consume: (response: Response, source: string, meta: ModelDownloadChunkMeta) => Promise<T>,
    options: {
        signal?: AbortSignal; timeoutMs?: number; connectTimeoutMs?: number; idleTimeoutMs?: number; preference?: ModelSourcePreference;
        customMirrorUrl?: string;
        /** 显式多镜像候选 URL 列表（有序去重并遵守 sessionMemory 降级）。 */
        candidateUrls?: readonly string[];
        /** 下载前先并发探活内置及自定义镜像，实时更新优选排序。 */
        probeBeforeDownload?: boolean;
        /** 可选 HTTP Range 断点续传配置。 */
        resume?: ModelDownloadResumeOptions;
        /** 多文件任务共用时记住本次任务内可用/失效的镜像源，避免后续文件反复等待失效源超时。 */
        sessionMemory?: ModelDownloadSessionMemory;
        /** 单文件解码后字节上限；即使没有响应长度也按实际接收字节拦截。 */
        maxBytes?: number;
        /** 每个来源回报已累计字节（续传从 offset 起计，回退全量从 0 起计）；total 仅在给出未压缩长度时提供。 */
        onProgress?: (loaded: number, total?: number) => void;
        /** 详细分片进度回调，含来源枚举、尝试序号、是否续传、偏移量与 ETag。 */
        onDetailedProgress?: (detail: ModelDownloadProgressDetail) => void;
        /** 只传固定来源枚举与尝试序号，不向界面暴露下载 URL、请求头或凭据。 */
        onSourceStatus?: (status: ModelDownloadStatus) => void;
    } = {},
): Promise<T> {
    if (options.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0)) throw new Error('模型文件大小上限无效');
    const resumeOffset = options.resume?.offset ?? 0;
    if (!Number.isSafeInteger(resumeOffset) || resumeOffset < 0) throw new Error('断点续传偏移量无效');
    const expectedTotalBytes = options.resume?.expectedTotalBytes;
    if (expectedTotalBytes !== undefined && (!Number.isSafeInteger(expectedTotalBytes) || expectedTotalBytes <= 0 || resumeOffset >= expectedTotalBytes)) {
        throw new Error('断点续传预期总长度无效');
    }
    if (options.maxBytes !== undefined && resumeOffset >= options.maxBytes) throw new Error('断点续传偏移量超过大小上限');
    const expectedStrongEtag = extractStrongEtag(options.resume?.etag);
    const fallbackLastModified = options.resume?.lastModified?.trim() || undefined;
    const ifRangeValidator = expectedStrongEtag ?? fallbackLastModified;

    const active = () => {if (options.signal?.aborted) throw new DOMException('模型下载已取消', 'AbortError');};
    if (options.probeBeforeDownload) {
        active();
        await probeEdgeMirrors({
            customMirrorUrl: options.customMirrorUrl,
            signal: options.signal,
        });
        active();
    }

    let failure: unknown;
    const sources = buildCandidateSourceList(url, options);
    for (const [index, source] of sources.entries()) {
        active();
        const controller = new AbortController();
        const abort = () => controller.abort();
        options.signal?.addEventListener('abort', abort, {once: true});
        const idleTimeoutMs = options.idleTimeoutMs ?? 20_000;
        const watchdogIntervalMs = Math.min(1_000, Math.max(1, idleTimeoutMs));
        let lastActivityAt = Date.now();
        let watchdog: ReturnType<typeof setInterval> | undefined;
        const startWatchdog = () => {
            lastActivityAt = Date.now();
            watchdog = setInterval(() => {
                if (Date.now() - lastActivityAt >= idleTimeoutMs) abort();
            }, watchdogIntervalMs);
        };
        const stopWatchdog = () => {
            if (watchdog !== undefined) {
                clearInterval(watchdog);
                watchdog = undefined;
            }
        };
        const total = setTimeout(abort, options.timeoutMs ?? 300_000);
        const connecting = setTimeout(abort, options.connectTimeoutMs ?? 10_000);
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        let originalBody: Response['body'] | undefined;
        let target: ReadableStreamDefaultController<Uint8Array> | undefined;
        const interrupted = new Promise<never>((_resolve, reject) => {
            controller.signal.addEventListener('abort', () => {
                const error = new DOMException('模型下载超时或已取消', 'TimeoutError');
                target?.error(error);
                reject(error);
            }, {once: true});
        });
        // 取消可能早于某一阶段的 race 安装，提前接住拒绝避免未处理异常。
        void interrupted.catch(() => undefined);
        const origin = new URL(source).origin;
        const sourceId = origin === 'https://modelscope.cn' ? 'modelscope' : origin === OFFICIAL ? 'huggingface'
            : origin === MIRRORS[0] ? 'hf-mirror' : 'other';
        const status = (state: ModelDownloadStatus['state']) => {
            try {options.onSourceStatus?.({source: sourceId, attempt: index + 1, attempts: sources.length, state});} catch { /* 展示失败不改变下载。 */ }
        };
        try {
            status('connecting');
            active();
            const fetchInit: RequestInit = resumeOffset > 0
                ? {
                    signal: controller.signal,
                    credentials: 'omit',
                    referrerPolicy: 'no-referrer',
                    headers: ifRangeValidator
                        ? {Range: `bytes=${resumeOffset}-`, 'If-Range': ifRangeValidator}
                        : {Range: `bytes=${resumeOffset}-`},
                }
                : {signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer'};
            const fetched = fetch(source, fetchInit).then(response => {
                if (controller.signal.aborted) {cancelUnreadResponseBody(response); throw new DOMException('模型下载来源已失效', 'TimeoutError');}
                return response;
            });
            const response = await Promise.race([fetched, interrupted]);
            clearTimeout(connecting);
            originalBody = response.body;
            active();
            if (response.status === 416) throw new Error('模型文件续传范围无效（416）');
            if (!response.ok) throw new Error(`模型文件下载失败（${response.status}）`);
            if (/text\/html/iu.test(response.headers.get('Content-Type') ?? '')) throw new Error('模型下载来源返回了网页');
            if (!response.body) throw new Error('模型文件下载缺少响应体');
            // 压缩传输时 Content-Length 是编码后的大小，与流出的字节数不可比，此时不提供总量。
            const rawLength = response.headers.get('Content-Encoding') ? NaN : Number(response.headers.get('Content-Length'));
            const headerLength = Number.isFinite(rawLength) && rawLength > 0 ? rawLength : undefined;
            const responseEtag = response.headers.get('ETag')?.trim() || undefined;
            const responseLastModified = response.headers.get('Last-Modified')?.trim() || undefined;
            let resumed = false;
            let effectiveOffset = 0;
            let expectedStreamBytes = headerLength;
            let reportedTotal = headerLength;
            if (resumeOffset > 0) {
                if (response.status === 206) {
                    const parsedRange = parseContentRangeHeader(response.headers.get('Content-Range'));
                    if (!parsedRange || parsedRange.start !== resumeOffset || parsedRange.end !== parsedRange.total - 1) {
                        throw new Error('模型文件断点续传 Content-Range 校验失败');
                    }
                    if (expectedTotalBytes !== undefined && parsedRange.total !== expectedTotalBytes) {
                        throw new Error('模型文件断点续传总长度不匹配');
                    }
                    if (expectedStrongEtag && responseEtag && responseEtag !== expectedStrongEtag) {
                        throw new Error('模型文件断点续传 ETag 不匹配');
                    }
                    resumed = true;
                    effectiveOffset = resumeOffset;
                    expectedStreamBytes = parsedRange.total - resumeOffset;
                    reportedTotal = parsedRange.total;
                } else if (response.status === 200) {
                    if (expectedTotalBytes !== undefined && headerLength !== undefined && headerLength !== expectedTotalBytes) {
                        throw new Error('模型文件全量回退总长度不匹配');
                    }
                    const reason = expectedStrongEtag && responseEtag && responseEtag !== expectedStrongEtag
                        ? 'validator-mismatch'
                        : 'server-ignored-range';
                    await options.resume?.onResetToFull?.({source, reason, total: headerLength});
                } else {
                    throw new Error(`模型文件断点续传状态码无效（${response.status}）`);
                }
            }
            if (options.maxBytes !== undefined && reportedTotal !== undefined && reportedTotal > options.maxBytes) {
                throw new Error('模型文件超过大小上限');
            }
            reader = response.body.getReader();
            let received = 0;
            let receiving = false;
            let lastProgressAt = -Infinity;
            let lastProgressLoaded = -1;
            const PROGRESS_THROTTLE_MS = 80;
            const emitProgress = (force: boolean) => {
                const loaded = effectiveOffset + received;
                const nowMs = Date.now();
                if (loaded === lastProgressLoaded) return;
                if (!force && nowMs - lastProgressAt < PROGRESS_THROTTLE_MS) {
                    return;
                }
                lastProgressAt = nowMs;
                lastProgressLoaded = loaded;
                try {options.onProgress?.(loaded, reportedTotal);} catch { /* 进度展示不能中断下载。 */ }
                try {
                    options.onDetailedProgress?.({
                        source: sourceId,
                        attempt: index + 1,
                        attempts: sources.length,
                        loaded,
                        total: reportedTotal,
                        resumed,
                        offset: effectiveOffset,
                        ...(responseEtag ? {etag: responseEtag} : {}),
                    });
                } catch { /* 详细进度展示不能中断下载。 */ }
            };
            emitProgress(true);
            startWatchdog();
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {target = controller;},
                async pull(output) {
                    try {
                        lastActivityAt = Date.now();
                        const chunk = await reader!.read();
                        if (controller.signal.aborted) throw new DOMException('模型下载超时', 'TimeoutError');
                        if (chunk.done) {
                            if (expectedStreamBytes !== undefined && received !== expectedStreamBytes) throw new Error('模型文件响应长度不完整');
                            stopWatchdog();
                            emitProgress(true);
                            output.close();
                        } else {
                            lastActivityAt = Date.now();
                            received += chunk.value.byteLength;
                            const loaded = effectiveOffset + received;
                            if (options.maxBytes !== undefined && loaded > options.maxBytes) throw new Error('模型文件超过大小上限');
                            if (expectedStreamBytes !== undefined && received > expectedStreamBytes) throw new Error('模型文件响应长度超出预期');
                            if (!receiving && received > 0) {receiving = true; status('receiving');}
                            emitProgress(expectedStreamBytes !== undefined && received === expectedStreamBytes);
                            output.enqueue(chunk.value);
                        }
                    } catch (error) {output.error(error);}
                },
                cancel: reason => reader!.cancel(reason),
            });
            const wrappedHeaders = new Headers(response.headers);
            // fetch() 已自动解压响应体，继续携带 Content-Encoding 会导致 CacheStorage 读回损坏内容；
            // 同时移除 Vary: * 与 Set-Cookie，避免 Cache.put 抛错或污染扩展缓存。
            if (wrappedHeaders.has('Content-Encoding')) {
                wrappedHeaders.delete('Content-Encoding');
                wrappedHeaders.delete('Content-Length');
            }
            wrappedHeaders.delete('Transfer-Encoding');
            wrappedHeaders.delete('Set-Cookie');
            if ((wrappedHeaders.get('Vary') ?? '').includes('*')) {
                wrappedHeaders.delete('Vary');
            }
            const chunkMeta: ModelDownloadChunkMeta = {
                resumed,
                offset: effectiveOffset,
                ...(reportedTotal !== undefined ? {total: reportedTotal} : {}),
                ...(responseEtag ? {etag: responseEtag} : {}),
                ...(responseLastModified ? {lastModified: responseLastModified} : {}),
            };
            const consuming = consume(
                new Response(stream, {status: response.status, statusText: response.statusText, headers: wrappedHeaders}),
                source,
                chunkMeta,
            );
            const result = await Promise.race([consuming, interrupted]);
            active();
            if (controller.signal.aborted) throw new DOMException('模型下载超时', 'TimeoutError');
            if (options.sessionMemory && sources.length > 1) {
                options.sessionMemory.preferredOrigin = origin;
                options.sessionMemory.demotedOrigins.delete(origin);
            }
            return result;
        } catch (error) {
            active();
            if (error instanceof Error && error.name === 'QuotaExceededError') throw error;
            if (options.sessionMemory && sources.length > 1) {
                if (options.sessionMemory.preferredOrigin === origin) options.sessionMemory.preferredOrigin = undefined;
                options.sessionMemory.demotedOrigins.add(origin);
            }
            failure = controller.signal.aborted ? new Error('模型文件下载超过等待时限', {cause: error}) : error;
        } finally {
            stopWatchdog(); clearTimeout(total); clearTimeout(connecting); controller.abort();
            options.signal?.removeEventListener('abort', abort);
            if (reader) {
                try {void reader.cancel().catch(() => undefined);} catch { /* 清理失败不拦截回退。 */ }
                try {reader.releaseLock();} catch { /* 不等待不合作的底层读取。 */ }
            } else cancelUnreadResponseBody({body: originalBody});
        }
    }
    throw failure;
}
