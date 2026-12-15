/**
 * @file src/features/video-subtitle/content/bilibiliCaptionBridge.ts
 * 文件职责：在隔离世界与 B 站播放器之间只读传递当前分 P 的媒体身份。
 * 主要内容：请求和应答校验来源、请求编号及分 P；接入主世界 bridge 启停事件，在禁用或离开时清理全局监听与宿主句柄并校验 pagehide/pageshow 的 isTrusted 与 persisted；播放器尚未切换时有界等待，取消和超时释放监听与轮询。
 * 模块边界：不拦截 fetch/XHR、不返回账号数据或执行页面指令；字幕资源由隔离世界独立校验并读取。
 */
import {captionRecord} from './courseCaptionData';
export const BILIBILI_BRIDGE_DISPOSE_EVENT = 'fluentread-bilibili-bridge-dispose';
export const BILIBILI_BRIDGE_ENABLE_EVENT = 'fluentread-bilibili-bridge-enable';

const REQUEST = 'fluent-read:bilibili-caption-manifest:request';
const RESPONSE = 'fluent-read:bilibili-caption-manifest:response';
const STATE = '__fluentReadCaptionManifestBridge';
const activeLifecycles = new WeakMap<Window, () => void>();

export function installBilibiliCaptionBridge(page: Window, documentEvents?: EventTarget): () => void {
    const host = page as unknown as Record<string, unknown>;
    if (typeof host[STATE] === 'function') return host[STATE] as () => void;
    activeLifecycles.get(page)?.();
    const docTarget = documentEvents ?? (page as {document?: EventTarget}).document;
    let enabled = false;
    let suspended = false;
    let disposed = false;
    const listener = (event: MessageEvent) => {
        const data = captionRecord(event.data);
        if (event.source !== page || event.origin !== page.location.origin || data.type !== REQUEST
            || typeof data.requestId !== 'string' || data.requestId.length > 100 || typeof data.part !== 'string') return;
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
            if (!candidates.includes(data.part as string) || !Number.isSafeInteger(manifest.cid) || Number(manifest.cid) <= 0) return;
            page.postMessage({type: RESPONSE, requestId: data.requestId, part: data.part, cid: manifest.cid}, page.location.origin);
        } catch { /* 播放器尚未就绪，客户端在自己的有界预算内重试。 */ }
    };
    const detachBridge = () => {
        if (!enabled) return;
        enabled = false;
        suspended = false;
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
            page.removeEventListener('message', listener);
        } else {
            dispose();
        }
    };
    const resume = (event: PageTransitionEvent) => {
        if (!event.isTrusted || !event.persisted || !suspended) return;
        suspended = false;
        page.addEventListener('message', listener);
    };
    activeLifecycles.set(page, dispose);
    docTarget?.addEventListener(BILIBILI_BRIDGE_DISPOSE_EVENT, detachBridge);
    docTarget?.addEventListener(BILIBILI_BRIDGE_ENABLE_EVENT, attachBridge);
    attachBridge();
    return dispose;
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
                && data.requestId === requestId && data.part === part && Number.isSafeInteger(data.cid) && Number(data.cid) > 0) finish(Number(data.cid));
        };
        const send = () => page.postMessage({type: REQUEST, requestId, part}, page.location.origin);
        const abort = () => finish();
        const poll = setInterval(send, 250), timeout = setTimeout(() => finish(), 5000);
        page.addEventListener('message', listener); signal.addEventListener('abort', abort, {once: true});
        send();
    });
}
