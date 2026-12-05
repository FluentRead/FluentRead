/**
 * @file src/app/background/handlers/contentUiCss.ts
 * 文件职责：为内容脚本 Shadow UI 提供受限白名单样式文本回退读取通道，解决 Safari 严格宿主页面 CSP 拦截内容脚本直接 fetch 扩展样式的问题。
 * 主要内容：导出 CONTENT_UI_CSS_MESSAGE_TYPE、ALLOWED_CONTENT_UI_CSS_PATHS 与 createContentUiCssHandler；校验发送方同扩展身份与固定样式路径白名单，从扩展自有源读取并缓存 content.css 与 neteaseMailFrame.css 文本。
 * 模块边界：仅响应扩展自有内容脚本的白名单静态样式读取请求，不接受任意路径或外部 URL，不读写用户配置，也不操作网页 DOM。
 */
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';

export const CONTENT_UI_CSS_MESSAGE_TYPE = 'loadContentUiCss' as const;

export const ALLOWED_CONTENT_UI_CSS_PATHS: ReadonlySet<string> = new Set([
    '/content-scripts/content.css',
    '/content-scripts/neteaseMailFrame.css',
]);

export interface ContentUiCssRequest {
    readonly type: typeof CONTENT_UI_CSS_MESSAGE_TYPE;
    readonly path: string;
}

export type ContentUiCssResponse =
    | {readonly success: true; readonly css: string}
    | {readonly success: false; readonly error: string};

export interface ContentUiCssHandlerDependencies {
    readonly runtimeId: string;
    readonly getUrl?: (path: string) => string;
    readonly fetchImpl?: typeof fetch;
}

export function createContentUiCssHandler(
    dependencies: ContentUiCssHandlerDependencies,
): BackgroundMessageHandler<unknown, ContentUiCssRequest, ContentUiCssResponse> {
    const cache = new Map<string, string>();
    const getUrl = dependencies.getUrl ?? ((path: string) => browser.runtime.getURL(path));
    const fetchImpl = dependencies.fetchImpl ?? ((input: RequestInfo | URL) => fetch(input));

    return {
        type: CONTENT_UI_CSS_MESSAGE_TYPE,
        async handle(message, context) {
            const sender = (context as {sender?: {id?: unknown}} | undefined)?.sender;
            if (sender?.id !== dependencies.runtimeId) {
                return {success: false, error: '当前上下文无权读取内容界面样式'};
            }
            const path = (message as {path?: unknown} | undefined)?.path;
            if (typeof path !== 'string' || !ALLOWED_CONTENT_UI_CSS_PATHS.has(path)) {
                return {success: false, error: '不支持的内容界面样式路径'};
            }
            const cached = cache.get(path);
            if (cached !== undefined) {
                return {success: true, css: cached};
            }
            try {
                const response = await fetchImpl(getUrl(path));
                if (!response.ok) {
                    return {success: false, error: `样式读取失败 (HTTP ${response.status})`};
                }
                const css = await response.text();
                if (css) cache.set(path, css);
                return {success: true, css};
            } catch {
                return {success: false, error: '读取内容界面样式失败'};
            }
        },
    };
}
