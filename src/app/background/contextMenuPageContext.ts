/**
 * @file src/app/background/contextMenuPageContext.ts
 * 文件职责：把当前标签页 URL 归类为右键菜单可感知的页面能力类型，并结合网站停用名单推导准确的站点禁用状态。
 * 主要内容：区分扩展文档阅读页、在线 PDF、浏览器内部/商店等不可翻译页和普通网页；在 URL 可用且包含站点域名时以禁用名单为真值，否则回退至已有状态。
 * 模块边界：本文件只做页面 URL 分类与禁用态推导，不发送运行时消息、不操作 browser.contextMenus，也不修改配置存储。
 */
import type {ContextMenuPageKind} from '@/src/core/context-menu/domain';
import {isExtensionDisabledOnSite, normalizeSiteHostname} from '@/src/core/site-rules/domain';
import {getPdfSourceUrl} from '@/src/features/document-translation/core/pdfSource';

const SUPPORTED_WEB_PROTOCOLS = new Set(['http:', 'https:', 'file:']);

function stripUrlSuffix(url: string): string {
    return url.split(/[?#]/u)[0];
}

function isExtensionStoreUrl(parsed: URL): boolean {
    const host = parsed.hostname.toLowerCase();
    if (host === 'chromewebstore.google.com' || host === 'addons.mozilla.org') return true;
    if (host === 'chrome.google.com' && /^\/webstore(?:\/|$)/iu.test(parsed.pathname)) return true;
    if (host === 'microsoftedge.microsoft.com' && /^\/addons(?:\/|$)/iu.test(parsed.pathname)) return true;
    return false;
}

/** 读取扩展自有文档阅读页的基础地址；测试或受限环境未暴露 runtime.getURL 时返回空字符串。 */
export function getDocumentReaderBaseUrl(): string {
    const url = typeof browser !== 'undefined' ? browser.runtime?.getURL?.('/document.html') : undefined;
    return typeof url === 'string' && url.length > 0 ? stripUrlSuffix(url) : '';
}

/** 根据标签页 URL 分类页面能力；URL 缺失时保守视为普通网页，避免无 URL 权限时误隐藏菜单。 */
export function classifyContextMenuPageKind(
    url: string | undefined,
    documentReaderBaseUrl = getDocumentReaderBaseUrl(),
): ContextMenuPageKind {
    const trimmed = typeof url === 'string' ? url.trim() : '';
    if (!trimmed) return 'web';
    if (documentReaderBaseUrl && stripUrlSuffix(trimmed) === stripUrlSuffix(documentReaderBaseUrl)) {
        return 'documentReader';
    }
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return 'unsupported';
    }
    if (!SUPPORTED_WEB_PROTOCOLS.has(parsed.protocol.toLowerCase())) return 'unsupported';
    if (isExtensionStoreUrl(parsed)) return 'unsupported';
    if (getPdfSourceUrl(trimmed) !== null) return 'pdf';
    return 'web';
}

/** 当页面 URL 具备基础域名时以共享停用名单为真值，否则沿用回退状态。 */
export function resolveContextMenuSiteDisabled(
    url: string | undefined,
    fallback: boolean,
    disabledDomains: readonly string[] | undefined,
): boolean {
    if (!url || !normalizeSiteHostname(url)) return fallback;
    return isExtensionDisabledOnSite(url, disabledDomains);
}
