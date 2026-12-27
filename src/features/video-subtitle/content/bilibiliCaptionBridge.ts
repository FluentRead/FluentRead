/**
 * @file src/features/video-subtitle/content/bilibiliCaptionBridge.ts
 * 文件职责：在隔离世界与 B 站播放器之间传递当前分 P 的媒体身份与有界 WBI 字幕轨道元数据。
 * 主要内容：优先读取 player.getManifest() 并回退到 window.__INITIAL_STATE__；有界旁路 /x/player/wbi/v2 及带 w_rid 的 /x/player/v2 响应，仅保留校验后的 {aid, bvid, cid, subtitles}；接入主世界启停与 BFCache 恢复事件并在禁用/离开时完整恢复 fetch/XHR 与清理缓存；保持有界等待与取消清理。
 * 模块边界：不转发账号信息、Cookie、签名查询参数或原始 JSON，不修改请求或执行页面指令；字幕正文仍由隔离世界校验并读取。
 */
import {captionRecord} from './courseCaptionData';
export const BILIBILI_BRIDGE_DISPOSE_EVENT = 'fluentread-bilibili-bridge-dispose';
export const BILIBILI_BRIDGE_ENABLE_EVENT = 'fluentread-bilibili-bridge-enable';

export interface BilibiliCapturedSubtitleTrack {
    lan: string;
    subtitle_url: string;
}
export interface BilibiliCapturedWbiSubtitlePayload {
    cid: number;
    aid?: number;
    bvid?: string;
    subtitles: BilibiliCapturedSubtitleTrack[];
}

const REQUEST = 'fluent-read:bilibili-caption-manifest:request';
const RESPONSE = 'fluent-read:bilibili-caption-manifest:response';
const SUBTITLES_REQUEST = 'fluent-read:bilibili-caption-subtitles:request';
const SUBTITLES_RESPONSE = 'fluent-read:bilibili-caption-subtitles:response';
const STATE = '__fluentReadCaptionManifestBridge';
const MAX_WBI_BYTES = 2_000_000;
const MAX_CAPTURED_SUBTITLES = 32;
const MAX_SUBTITLE_TRACKS = 64;
const SUBTITLES_QUERY_TIMEOUT_MS = 150;
const activeLifecycles = new WeakMap<Window, () => void>();
const capturedByWindow = new WeakMap<Window, Map<number, BilibiliCapturedWbiSubtitlePayload>>();

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
interface XhrLike { responseType?: string; status?: number; responseText?: unknown; addEventListener(type: string, listener: () => void, options?: {once?: boolean}): void }
interface XhrProto { open(this: XhrLike, method: string, url: unknown, ...rest: unknown[]): unknown; send(this: XhrLike, body?: unknown): unknown }

function rememberPayload(map: Map<number, BilibiliCapturedWbiSubtitlePayload>, payload: BilibiliCapturedWbiSubtitlePayload): void {
    map.delete(payload.cid);
    if (map.size >= MAX_CAPTURED_SUBTITLES) {
        map.delete(map.keys().next().value!);
    }
    map.set(payload.cid, payload);
}

function getRequestUrl(input: unknown): string {
    if (typeof input === 'string') return input;
    if (!input || typeof input !== 'object') return '';
    const record = input as {href?: unknown; url?: unknown};
    return typeof record.href === 'string' ? record.href : typeof record.url === 'string' ? record.url : '';
}

function isBilibiliWbiPlayerUrl(raw: string, baseHref: string): boolean {
    if (!raw || raw.length > 8192) return false;
    try {
        const url = new URL(raw, baseHref);
        if (url.origin !== 'https://api.bilibili.com') return false;
        return url.pathname === '/x/player/wbi/v2'
            || (url.pathname === '/x/player/v2' && Boolean(url.searchParams.get('w_rid')));
    } catch { return false; }
}

function sanitizeSubtitleTracks(raw: unknown, baseHref: string): BilibiliCapturedSubtitleTrack[] | null {
    if (!Array.isArray(raw)) return null;
    const tracks: BilibiliCapturedSubtitleTrack[] = [];
    for (const item of raw.slice(0, MAX_SUBTITLE_TRACKS)) {
        const entry = captionRecord(item);
        const lan = typeof entry.lan === 'string' ? entry.lan.trim() : '';
        const rawUrl = entry.subtitle_url;
        if (!lan || lan.length > 64 || typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 8192) continue;
        try {
            const parsed = new URL(rawUrl, baseHref);
            if (parsed.protocol !== 'https:' || parsed.username || parsed.password
                || !/(^|\.)(?:hdslb|bilibili|biliapi)\.com$/.test(parsed.hostname)) continue;
            tracks.push({lan, subtitle_url: parsed.href});
        } catch { /* 忽略非法字幕地址。 */ }
    }
    // 非空原列表全部未通过域名校验时视为未知状态，交回隔离世界按错误处理。
    return raw.length > 0 && tracks.length === 0 ? null : tracks;
}

function buildSubtitlePayload(data: Record<string, unknown>, subtitles: BilibiliCapturedSubtitleTrack[]): BilibiliCapturedWbiSubtitlePayload {
    const aid = Number(data.aid);
    const bvid = typeof data.bvid === 'string' && /^BV[\dA-Za-z]{10}$/.test(data.bvid) ? data.bvid : undefined;
    return {
        cid: Number(data.cid),
        ...(Number.isSafeInteger(aid) && aid > 0 ? {aid} : {}),
        ...(bvid ? {bvid} : {}),
        subtitles,
    };
}

function extractWbiSubtitlePayload(text: unknown, baseHref: string): BilibiliCapturedWbiSubtitlePayload | null {
    if (typeof text !== 'string' || !text || text.length > MAX_WBI_BYTES) return null;
    let parsed: Record<string, unknown>;
    try { parsed = captionRecord(JSON.parse(text)); } catch { return null; }
    if (parsed.code !== 0) return null;
    const data = captionRecord(parsed.data);
    const cid = Number(data.cid);
    if (!Number.isSafeInteger(cid) || cid <= 0) return null;
    const subtitles = sanitizeSubtitleTracks(captionRecord(data.subtitle).subtitles, baseHref);
    return subtitles ? buildSubtitlePayload(data, subtitles) : null;
}

function sanitizeIncomingPayload(value: unknown, expectedCid: number, baseHref: string): BilibiliCapturedWbiSubtitlePayload | null {
    const data = captionRecord(value);
    if (Number(data.cid) !== expectedCid) return null;
    const subtitles = sanitizeSubtitleTracks(data.subtitles, baseHref);
    return subtitles ? buildSubtitlePayload(data, subtitles) : null;
}

function saveCapturedPayload(page: Window, payload: BilibiliCapturedWbiSubtitlePayload): void {
    let cache = capturedByWindow.get(page);
    if (!cache) {
        cache = new Map();
        capturedByWindow.set(page, cache);
    }
    rememberPayload(cache, payload);
}

async function readBoundedFetchText(response: Response): Promise<string | null> {
    const contentLength = Number(response.headers?.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_WBI_BYTES) {
        void response.body?.cancel().catch(() => undefined);
        return null;
    }
    if (!response.body) {
        const text = await response.text();
        return text.length <= MAX_WBI_BYTES ? text : null;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    let bytes = 0;
    try {
        while (true) {
            const part = await reader.read();
            if (part.done) break;
            bytes += part.value.byteLength;
            if (bytes > MAX_WBI_BYTES) {
                void reader.cancel().catch(() => undefined);
                return null;
            }
            chunks.push(decoder.decode(part.value, {stream: true}));
        }
        chunks.push(decoder.decode());
        return chunks.join('');
    } finally {
        reader.releaseLock();
    }
}

function readInitialStateCid(host: Record<string, unknown>, part: string): number {
    const state = captionRecord(host.__INITIAL_STATE__);
    const videoData = captionRecord(state.videoData);
    const rawP = Number(state.p);
    const p = Number.isSafeInteger(rawP) && rawP > 0 ? rawP : 1;
    const bvid = typeof videoData.bvid === 'string' ? videoData.bvid : typeof state.bvid === 'string' ? state.bvid : '';
    const aid = Number(videoData.aid ?? state.aid);
    if ((bvid && part === `${bvid}:${p}`) || (Number.isSafeInteger(aid) && aid > 0 && part === `av${aid}:${p}`)) {
        const pages = Array.isArray(videoData.pages) ? videoData.pages : [];
        const pageEntry = pages.map(captionRecord).find(entry => Number(entry.page) === p);
        const cid = Number(pageEntry ? pageEntry.cid : p === 1 ? videoData.cid : 0);
        if (Number.isSafeInteger(cid) && cid > 0) return cid;
    }
    const epInfo = captionRecord(state.epInfo);
    const epId = Number(epInfo.id);
    const seasonId = Number(captionRecord(state.mediaInfo).season_id ?? epInfo.season_id);
    if ((Number.isSafeInteger(epId) && epId > 0 && part === `ep${epId}`)
        || (Number.isSafeInteger(seasonId) && seasonId > 0 && part === `ss${seasonId}`)) {
        const cid = Number(epInfo.cid);
        if (Number.isSafeInteger(cid) && cid > 0) return cid;
    }
    return 0;
}

function readManifestCid(host: Record<string, unknown>, part: string): number {
    try {
        const player = host.player as {getManifest?(): unknown} | undefined;
        const manifest = captionRecord(player?.getManifest?.());
        const pageNumber = Number(manifest.p);
        const p = Number.isSafeInteger(pageNumber) && pageNumber > 0 ? pageNumber : 1;
        const candidates = [`${manifest.bvid}:${p}`, `av${manifest.aid}:${p}`];
        const epId = Number(manifest.epId ?? manifest.epid);
        if (Number.isSafeInteger(epId) && epId > 0) candidates.push(`ep${epId}`);
        const seasonId = Number(manifest.seasonId ?? manifest.ssid);
        if (Number.isSafeInteger(seasonId) && seasonId > 0) candidates.push(`ss${seasonId}`);
        if (candidates.includes(part) && Number.isSafeInteger(manifest.cid) && Number(manifest.cid) > 0) {
            return Number(manifest.cid);
        }
    } catch { /* 播放器尚未就绪，回退到初始状态或在客户端有界预算内重试。 */ }
    return readInitialStateCid(host, part);
}

export function installBilibiliCaptionBridge(page: Window, documentEvents?: EventTarget): () => void {
    const host = page as unknown as Record<string, unknown>;
    if (typeof host[STATE] === 'function') return host[STATE] as () => void;
    activeLifecycles.get(page)?.();
    const docTarget = documentEvents ?? (page as {document?: EventTarget}).document;
    const captured = new Map<number, BilibiliCapturedWbiSubtitlePayload>();
    const xhrUrls = new WeakMap<XhrLike, string>();
    let enabled = false;
    let suspended = false;
    let disposed = false;
    let originalFetch: FetchLike | null = null;
    let wrappedFetch: FetchLike | null = null;
    let xhrProto: XhrProto | null = null;
    let originalOpen: XhrProto['open'] | null = null;
    let wrappedOpen: XhrProto['open'] | null = null;
    let originalSend: XhrProto['send'] | null = null;
    let wrappedSend: XhrProto['send'] | null = null;

    const recordWbi = (text: unknown) => {
        if (!enabled || suspended) return;
        const payload = extractWbiSubtitlePayload(text, page.location.href);
        if (payload) rememberPayload(captured, payload);
    };
    const installNetworkCapture = () => {
        if (typeof host.fetch === 'function' && !wrappedFetch) {
            originalFetch = host.fetch as FetchLike;
            const baseFetch = originalFetch;
            wrappedFetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
                const reqUrl = getRequestUrl(input);
                const result = baseFetch.call(this, input, init);
                if (enabled && !suspended && isBilibiliWbiPlayerUrl(reqUrl, page.location.href)) {
                    void result.then(response => {
                        if (!enabled || suspended || !response?.ok || typeof response.clone !== 'function') return;
                        return readBoundedFetchText(response.clone()).then(recordWbi);
                    }).catch(() => undefined);
                }
                return result;
            };
            host.fetch = wrappedFetch;
        }
        const proto = (host.XMLHttpRequest as {prototype?: XhrProto} | undefined)?.prototype;
        if (proto && typeof proto.open === 'function' && typeof proto.send === 'function' && !wrappedOpen) {
            xhrProto = proto;
            originalOpen = proto.open;
            originalSend = proto.send;
            const baseOpen = originalOpen;
            const baseSend = originalSend;
            wrappedOpen = function (this: XhrLike, method: string, url: unknown, ...rest: unknown[]) {
                xhrUrls.set(this, getRequestUrl(url));
                return baseOpen.call(this, method, url, ...rest);
            };
            wrappedSend = function (this: XhrLike, body?: unknown) {
                const reqUrl = xhrUrls.get(this);
                if (enabled && !suspended && reqUrl && isBilibiliWbiPlayerUrl(reqUrl, page.location.href)) {
                    this.addEventListener('load', () => {
                        if (this.status !== undefined && (this.status < 200 || this.status >= 300)) return;
                        if (!this.responseType || this.responseType === 'text') recordWbi(this.responseText);
                    }, {once: true});
                }
                return baseSend.call(this, body);
            };
            proto.open = wrappedOpen;
            proto.send = wrappedSend;
        }
    };
    const restoreNetworkCapture = () => {
        if (wrappedFetch && host.fetch === wrappedFetch) host.fetch = originalFetch;
        originalFetch = null;
        wrappedFetch = null;
        if (xhrProto) {
            if (wrappedOpen && xhrProto.open === wrappedOpen) xhrProto.open = originalOpen!;
            if (wrappedSend && xhrProto.send === wrappedSend) xhrProto.send = originalSend!;
        }
        xhrProto = null;
        originalOpen = null;
        wrappedOpen = null;
        originalSend = null;
        wrappedSend = null;
    };
    const listener = (event: MessageEvent) => {
        const data = captionRecord(event.data);
        if (event.source !== page || event.origin !== page.location.origin
            || typeof data.requestId !== 'string' || data.requestId.length > 100) return;
        if (data.type === SUBTITLES_REQUEST) {
            const cid = Number(data.cid);
            if (!Number.isSafeInteger(cid) || cid <= 0) return;
            page.postMessage({type: SUBTITLES_RESPONSE, requestId: data.requestId, cid, subtitlePayload: captured.get(cid) ?? null}, page.location.origin);
            return;
        }
        if (data.type !== REQUEST || typeof data.part !== 'string') return;
        const cid = readManifestCid(host, data.part);
        if (!cid) return;
        const subtitlePayload = captured.get(cid);
        page.postMessage(
            subtitlePayload
                ? {type: RESPONSE, requestId: data.requestId, part: data.part, cid, subtitlePayload}
                : {type: RESPONSE, requestId: data.requestId, part: data.part, cid},
            page.location.origin,
        );
    };
    const detachBridge = () => {
        if (!enabled) return;
        enabled = false;
        suspended = false;
        captured.clear();
        restoreNetworkCapture();
        page.removeEventListener('message', listener);
        page.removeEventListener('pagehide', leave);
        page.removeEventListener('pageshow', resume);
        delete host[STATE];
    };
    const attachBridge = () => {
        if (enabled) return;
        enabled = true;
        suspended = false;
        host[STATE] = dispose;
        installNetworkCapture();
        page.addEventListener('message', listener);
        page.addEventListener('pagehide', leave);
        page.addEventListener('pageshow', resume);
    };
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        detachBridge();
        docTarget?.removeEventListener(BILIBILI_BRIDGE_DISPOSE_EVENT, detachBridge);
        docTarget?.removeEventListener(BILIBILI_BRIDGE_ENABLE_EVENT, attachBridge);
        activeLifecycles.delete(page);
    };
    const leave = (event: PageTransitionEvent) => {
        if (!event.isTrusted) return;
        if (event.persisted) {
            suspended = true;
            restoreNetworkCapture();
            page.removeEventListener('message', listener);
        } else {
            dispose();
        }
    };
    const resume = (event: PageTransitionEvent) => {
        if (!event.isTrusted || !event.persisted || !suspended) return;
        suspended = false;
        installNetworkCapture();
        page.addEventListener('message', listener);
    };
    activeLifecycles.set(page, dispose);
    docTarget?.addEventListener(BILIBILI_BRIDGE_DISPOSE_EVENT, detachBridge);
    docTarget?.addEventListener(BILIBILI_BRIDGE_ENABLE_EVENT, attachBridge);
    attachBridge();
    return dispose;
}

export function getBilibiliCapturedSubtitles(page: Window, cid: number): BilibiliCapturedSubtitleTrack[] | null {
    const payload = capturedByWindow.get(page)?.get(cid);
    return payload ? payload.subtitles : null;
}

export function requestBilibiliCapturedSubtitles(
    page: Window,
    cid: number,
    signal: AbortSignal,
): Promise<BilibiliCapturedSubtitleTrack[] | null> {
    signal.throwIfAborted();
    const cached = getBilibiliCapturedSubtitles(page, cid);
    if (cached !== null) return Promise.resolve(cached);
    return new Promise((resolve, reject) => {
        const requestId = crypto.randomUUID();
        const finish = (tracks: BilibiliCapturedSubtitleTrack[] | null, aborted = false) => {
            clearTimeout(timeout);
            page.removeEventListener('message', listener);
            signal.removeEventListener('abort', abort);
            if (aborted) reject(signal.reason);
            else resolve(tracks);
        };
        const listener = (event: MessageEvent) => {
            const data = captionRecord(event.data);
            if (event.source !== page || event.origin !== page.location.origin
                || data.type !== SUBTITLES_RESPONSE || data.requestId !== requestId || Number(data.cid) !== cid) return;
            const payload = sanitizeIncomingPayload(data.subtitlePayload, cid, page.location.href);
            if (payload) {
                saveCapturedPayload(page, payload);
                finish(payload.subtitles);
                return;
            }
            finish(null);
        };
        const abort = () => finish(null, true);
        const timeout = setTimeout(() => finish(null), SUBTITLES_QUERY_TIMEOUT_MS);
        page.addEventListener('message', listener);
        signal.addEventListener('abort', abort, {once: true});
        page.postMessage({type: SUBTITLES_REQUEST, requestId, cid}, page.location.origin);
    });
}

export function requestBilibiliCaptionManifest(page: Window, part: string, signal: AbortSignal): Promise<number> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const requestId = crypto.randomUUID();
        const finish = (cid?: number) => {
            clearInterval(poll); clearTimeout(timeout);
            page.removeEventListener('message', listener); signal.removeEventListener('abort', abort);
            if (cid !== undefined) resolve(cid);
            else reject(signal.aborted ? signal.reason : new Error('字幕播放器身份读取超时'));
        };
        const listener = (event: MessageEvent) => {
            const data = captionRecord(event.data);
            if (event.source === page && event.origin === page.location.origin && data.type === RESPONSE
                && data.requestId === requestId && data.part === part && Number.isSafeInteger(data.cid) && Number(data.cid) > 0) {
                const cid = Number(data.cid);
                const payload = sanitizeIncomingPayload(data.subtitlePayload, cid, page.location.href);
                if (payload) saveCapturedPayload(page, payload);
                finish(cid);
            }
        };
        const send = () => page.postMessage({type: REQUEST, requestId, part}, page.location.origin);
        const abort = () => finish();
        const poll = setInterval(send, 250), timeout = setTimeout(() => finish(), 5000);
        page.addEventListener('message', listener); signal.addEventListener('abort', abort, {once: true});
        send();
    });
}
