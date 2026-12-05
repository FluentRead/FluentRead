/**
 * @file src/platform/browser/safariSitePermissions.ts
 * 文件职责：封装 Safari 扩展对当前网页与非免费翻译服务 API 域名的 origin 权限规范化、状态检查及同步用户手势授权入口。
 * 主要内容：将任意 HTTP/HTTPS 网址或接口端点转换为标准 WebExtension 主机匹配模式并提取展示主机名；在 Safari 下带超时与取消信号安全查询 browser.permissions.contains，提供严格不提前 await 的同步点击授权函数 requestSafariOriginAccess，以及可清理的权限变更事件订阅。
 * 模块边界：仅封装浏览器 host origin 权限查询与授权，不读写用户配置、不发起翻译或网络请求、不挂载界面；非 Safari 浏览器不拦截正常流程。
 */
import browser from 'webextension-polyfill';
import {browserCapabilities} from './capabilities';

export const SAFARI_ORIGIN_PERMISSION_TIMEOUT_MS = 2_000;

export type SafariOriginAccessStatus = 'granted' | 'missing' | 'invalid' | 'unavailable';

export interface SafariOriginCheckOptions {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
}

/** 将 HTTP/HTTPS 网址或主机匹配模式归一化为标准 origin 匹配模式（去除端口与路径）。 */
export function toOriginMatchPattern(input: string | null | undefined): string | null {
    if (typeof input !== 'string') return null;
    const trimmed = input.trim();
    if (!trimmed) return null;
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
    }
    return `${parsed.protocol}//${parsed.hostname}/*`;
}

/** 从网址或主机匹配模式提取用于界面提示的主机名；非法输入返回空字符串。 */
export function getOriginDisplayHost(input: string | null | undefined): string {
    const pattern = toOriginMatchPattern(input);
    if (!pattern) return '';
    return new URL(pattern).hostname;
}

/** 查询当前扩展是否已获得目标 origin 的访问权限；Safari 权限接口异常或超时返回 unavailable，不抛出未处理错误。 */
export async function hasSafariOriginAccess(
    urlOrPattern: string | null | undefined,
    options: SafariOriginCheckOptions = {},
): Promise<SafariOriginAccessStatus> {
    const pattern = toOriginMatchPattern(urlOrPattern);
    if (!pattern) return 'invalid';
    if (browserCapabilities.browser !== 'safari') return 'granted';
    if (options.signal?.aborted) throw options.signal.reason;
    const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? options.timeoutMs
        : SAFARI_ORIGIN_PERMISSION_TIMEOUT_MS;
    if (!(timeoutMs > 0)) return 'unavailable';
    if (typeof browser?.permissions?.contains !== 'function') {
        return 'unavailable';
    }
    return new Promise<SafariOriginAccessStatus>((resolve, reject) => {
        let settled = false;
        const finish = (status?: SafariOriginAccessStatus, abortReason?: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', onAbort);
            if (status !== undefined) resolve(status);
            else reject(abortReason);
        };
        const onAbort = () => finish(undefined, options.signal!.reason);
        const timer = setTimeout(() => finish('unavailable'), timeoutMs);
        options.signal?.addEventListener('abort', onAbort, {once: true});
        let query: Promise<boolean>;
        try {
            query = browser.permissions.contains({origins: [pattern]});
        } catch {
            finish('unavailable');
            return;
        }
        void Promise.resolve(query).then(
            granted => finish(granted === true ? 'granted' : 'missing'),
            () => finish('unavailable'),
        );
    });
}

/**
 * 必须直接从扩展页面的 click 回调同步调用；本函数不可改为 async，也不可在 permissions.request 前插入 await，
 * 否则 Safari WebKit 会丢弃用户激活手势并直接拒绝权限请求。
 */
export function requestSafariOriginAccess(urlOrPattern: string | null | undefined): Promise<boolean> {
    const pattern = toOriginMatchPattern(urlOrPattern);
    if (!pattern) return Promise.resolve(false);
    if (browserCapabilities.browser !== 'safari') return Promise.resolve(true);
    if (typeof browser?.permissions?.request !== 'function') {
        return Promise.resolve(false);
    }
    try {
        return Promise.resolve(browser.permissions.request({origins: [pattern]})).then(
            granted => granted === true,
            () => false,
        );
    } catch {
        return Promise.resolve(false);
    }
}

/** 仅在 Safari 上监听 host origin 权限增删事件，返回可重复调用的安全清理函数。 */
export function subscribeSafariOriginAccessChanges(
    listener: (change: 'added' | 'removed') => void,
): () => void {
    if (browserCapabilities.browser !== 'safari' || !browser?.permissions) {
        return () => undefined;
    }
    let active = true;
    const cleanups: Array<() => void> = [];
    for (const [eventName, change] of [['onAdded', 'added'], ['onRemoved', 'removed']] as const) {
        const event = browser.permissions?.[eventName];
        if (typeof event?.addListener !== 'function' || typeof event.removeListener !== 'function') continue;
        const handle = (details: {origins?: string[]}) => {
            if (active && details?.origins?.length) listener(change);
        };
        try {
            event.addListener(handle);
            cleanups.push(() => event.removeListener(handle));
        } catch {
            // 部分 WebKit 环境可能暂不暴露权限变更事件；界面会在重新激活或操作后复查权限。
        }
    }
    return () => {
        active = false;
        for (const cleanup of cleanups) {
            try {
                cleanup();
            } catch {
                // 扩展页面卸载时上下文可能已失效，忽略清理异常。
            }
        }
    };
}
