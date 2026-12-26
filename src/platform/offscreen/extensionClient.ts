/**
 * @file src/platform/offscreen/extensionClient.ts
 * 文件职责：为需要扩展自有 DOM 的后台功能选择浏览器容器，业务调用共享同一客户端契约。
 * 主要内容：Chrome/Edge 复用原生 Offscreen client；Firefox/Safari MV2 使用后台 iframe，Safari 通过同源页面传输避免原生 runtime 跳过发送页；共用 ready 握手、截止时间、取消和重建。
 * 模块边界：浏览器差异只限文档创建和查询；所有消息、OCR、绘图、字幕推理及朗读代码仍由现有共享运行时执行，Chrome Translator 保留自身浏览器限制。
 */
import {browserCapabilities, type BrowserBuildTarget} from '../browser/capabilities';
import {chromeOffscreenClient, createOffscreenClient, type OffscreenRuntimeApi} from './client';
import {createFirefoxBackgroundDocument} from './firefoxDocument';
import {createExtensionPageRuntime} from './extensionPageMessaging';

export function createExtensionDomClient(
    target: BrowserBuildTarget,
    getRuntime: () => OffscreenRuntimeApi & {getURL(path: string): string; readonly id?: string},
    getDocument: () => Document | undefined,
) {
    // Safari MV2 的后台同为页面，缺少 offscreen API 时与 Firefox 共用后台 iframe 容器。
    const hasBackgroundPage = (target.browser === 'firefox' || target.browser === 'safari') && target.manifestVersion === 2;
    if (!hasBackgroundPage) return chromeOffscreenClient;
    const host = createFirefoxBackgroundDocument(getDocument, path => getRuntime().getURL(path));
    const pageRuntime = createExtensionPageRuntime(getRuntime, host.getMessageTarget, () => getDocument()?.URL ?? '');
    const hasSameOriginPageListener = (): boolean => {
        try {
            return typeof host.getMessageTarget()?.__fluentReadExtensionPageMessage === 'function';
        } catch {
            return false;
        }
    };
    const runtime: OffscreenRuntimeApi = target.browser === 'safari'
        ? pageRuntime
        : {
            get lastError() {
                return pageRuntime.lastError ?? getRuntime().lastError;
            },
            sendMessage(message, callback) {
                if (hasSameOriginPageListener()) {
                    pageRuntime.sendMessage(message, callback);
                    return;
                }
                getRuntime().sendMessage(message, callback);
            },
        };
    return createOffscreenClient({
        getRuntime: () => runtime,
        getOffscreen: () => ({
            ...host,
            async closeDocument() {
                pageRuntime.dispose();
                await host.closeDocument!();
            },
        }),
        getDocumentContexts: host.getContexts,
    });
}

export const extensionDomClient = /* @__PURE__ */ createExtensionDomClient(
    browserCapabilities,
    () => chrome.runtime as unknown as OffscreenRuntimeApi & {getURL(path: string): string},
    () => globalThis.document,
);
