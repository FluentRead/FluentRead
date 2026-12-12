/**
 * @file src/app/background/documentNavigation.ts
 * 文件职责：装配文档相关后台消息，处理论文摘要页显式打开 PDF 阅读器的请求，以及阅读器模式把当前页正文暂存后在工作台打开、再由工作台取回的两次握手。
 * 主要内容：用浏览器提供的顶层发送者和共用的论文身份规则验证来源，按当前站点开关放行，并在来源窗口打开已有 PDF 阅读器；阅读器载荷只接受扩展自身顶层框架的 http(s) 页面，经校验后以随机标识写入扩展本地存储并限时有效，工作台取回后立即删除。
 * 模块边界：复用通用消息路由、论文 URL、阅读器入口与网页正文契约；不提取页面正文、不探测或下载远程文件，正文解析与翻译仍归文档阅读器。
 */
import {isExtensionDisabledOnSite} from '@/src/core/site-rules/domain';
import {resolvePaperPdfUrl} from '@/src/features/document-translation/core/paperPdfSites';
import {
    isReaderArticleId,
    normalizeReaderArticlePayload,
    READER_ARTICLE_PARAMETER,
    type ReaderArticlePayload,
} from '@/src/features/document-translation/core/webArticle';
import {createPdfReaderUrl} from '@/src/features/document-translation/core/pdfSource';
import {isBrowserTabId} from '@/src/platform/browser/ids';
import {config, configReady} from '@/src/services/config/store';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {createNativePdfSelectionHandler} from './nativePdfSelection';

type DocumentNavigationContext = {
    sender?: {
        id?: string;
        url?: string;
        frameId?: number;
        tab?: {id?: number; windowId?: number};
    };
};

type OpenPaperPdfMessage = {type: 'openPaperPdf'; url?: unknown};
type OpenPaperPdfResponse = {status: 'success' | 'invalid-source' | 'disabled' | 'failed'};

interface PaperPdfPorts {
    ready: Promise<unknown>;
    extensionId: string;
    isDisabled(url: string): boolean;
    openPdf(url: string, windowId?: number): Promise<unknown>;
}

export function createPaperPdfHandler(
    ports: PaperPdfPorts,
): BackgroundMessageHandler<DocumentNavigationContext, OpenPaperPdfMessage, OpenPaperPdfResponse> {
    return {
        type: 'openPaperPdf',
        async handle(message, {sender}) {
            const tab = sender?.tab;
            if (sender?.id !== ports.extensionId || sender.frameId !== 0 || !tab || !isBrowserTabId(tab.id)
                || !sender.url || typeof message.url !== 'string') return {status: 'invalid-source'};
            const pdfUrl = resolvePaperPdfUrl(sender.url, message.url);
            if (!pdfUrl) return {status: 'invalid-source'};
            try {
                await ports.ready;
                if (ports.isDisabled(sender.url)) return {status: 'disabled'};
                await ports.openPdf(pdfUrl, tab.windowId);
                return {status: 'success'};
            } catch {
                return {status: 'failed'};
            }
        },
    };
}

export function createDocumentNavigationHandlers<Context extends DocumentNavigationContext>(): readonly BackgroundMessageHandler<Context>[] {
    const getStashArea = () => (browser.storage as {session?: typeof browser.storage.local}).session ?? browser.storage.local;
    return [createNativePdfSelectionHandler<Context>(), createPaperPdfHandler({
        ready: configReady,
        extensionId: browser.runtime.id,
        isDisabled: url => config.on === false || isExtensionDisabledOnSite(url, config.disabledExtensionDomains),
        openPdf: (source, windowId) => browser.tabs.create({
            url: createPdfReaderUrl(browser.runtime.getURL('/document.html'), source),
            ...(windowId === undefined ? {} : {windowId}),
        }),
    }), ...createReaderArticleHandlers({
        extensionId: browser.runtime.id,
        documentUrl: browser.runtime.getURL('/document.html'),
        ready: configReady,
        isDisabled: url => config.on === false || isExtensionDisabledOnSite(url, config.disabledExtensionDomains),
        read: async key => (await getStashArea().get(key))[key],
        write: async (key, value) => {await getStashArea().set({[key]: value});},
        remove: async key => {await getStashArea().remove(key);},
        sweepExpired: async (prefix, cutoff) => {
            const area = getStashArea();
            const all = await area.get(null);
            const expired = Object.entries(all)
                .filter(([key, value]) => key.startsWith(prefix) && (!(value && typeof value === 'object' && typeof (value as {createdAt?: unknown}).createdAt === 'number') || (value as {createdAt: number}).createdAt < cutoff))
                .map(([key]) => key);
            if (expired.length) await area.remove(expired);
        },
        openWorkspace: (url, windowId) => browser.tabs.create({url, ...(windowId === undefined ? {} : {windowId})}),
        now: Date.now,
        randomId: () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join(''),
    })];
}

type OpenReaderArticleMessage = {type: 'openReaderArticle'; title?: unknown; html?: unknown; url?: unknown};
type OpenReaderArticleResponse = {status: 'success' | 'invalid' | 'disabled' | 'failed'; success: boolean};
type TakeReaderArticleMessage = {type: 'takeReaderArticle'; id?: unknown};
type TakeReaderArticleResponse = {status: 'success' | 'missing' | 'invalid'; payload?: ReaderArticlePayload};

const READER_ARTICLE_STORAGE_PREFIX = 'readerArticle:';
/** 暂存只服务于“打开工作台到取回”的几秒钟；十分钟内未取回即视为失效，避免残留页面内容。 */
const READER_ARTICLE_TTL_MS = 10 * 60_000;

export interface ReaderArticlePorts {
    readonly extensionId: string;
    /** 工作台页面的不带查询串地址，用于确认取回请求来自扩展自己的文档页。 */
    readonly documentUrl: string;
    readonly ready: Promise<unknown>;
    isDisabled(url: string): boolean;
    read(key: string): Promise<unknown>;
    write(key: string, value: unknown): Promise<void>;
    remove(key: string): Promise<void>;
    sweepExpired?(prefix: string, cutoff: number): Promise<void>;
    openWorkspace(url: string, windowId?: number): Promise<unknown>;
    now(): number;
    randomId(): string;
}

interface StoredReaderArticle {
    readonly payload: ReaderArticlePayload;
    readonly createdAt: number;
}

/**
 * 阅读器模式的两次握手：内容脚本提交当前页正文，后台校验来源与载荷后暂存并在同一窗口打开工作台；
 * 工作台凭 32 位十六进制标识取回，过期或不存在时删除暂存并返回 missing。
 */
export function createReaderArticleHandlers<Context extends DocumentNavigationContext>(
    ports: ReaderArticlePorts,
): readonly [
    BackgroundMessageHandler<Context, OpenReaderArticleMessage, OpenReaderArticleResponse>,
    BackgroundMessageHandler<Context, TakeReaderArticleMessage, TakeReaderArticleResponse>,
] {
    const storageKey = (id: string) => `${READER_ARTICLE_STORAGE_PREFIX}${id}`;
    return [{
        type: 'openReaderArticle',
        async handle(message, {sender}) {
            const tab = sender?.tab;
            const payload = normalizeReaderArticlePayload({title: message.title, html: message.html, url: message.url ?? sender?.url});
            if (sender?.id !== ports.extensionId || sender.frameId !== 0 || !tab || !isBrowserTabId(tab.id)
                // 载荷的来源地址必须就是发起请求的页面（忽略查询串与片段），内容脚本不能替别的网页提交正文。
                || !sender.url || !payload || payload.url.split(/[?#]/u)[0] !== sender.url.split(/[?#]/u)[0]) {
                return {status: 'invalid', success: false};
            }
            try {
                await ports.ready;
                if (ports.isDisabled(sender.url)) return {status: 'disabled', success: false};
                const id = ports.randomId();
                if (!isReaderArticleId(id)) return {status: 'failed', success: false};
                const now = ports.now();
                if (ports.sweepExpired) {
                    await ports.sweepExpired(READER_ARTICLE_STORAGE_PREFIX, now - READER_ARTICLE_TTL_MS).catch(() => undefined);
                }
                const key = storageKey(id);
                await ports.write(key, {payload, createdAt: now} satisfies StoredReaderArticle);
                try {
                    await ports.openWorkspace(`${ports.documentUrl}?${READER_ARTICLE_PARAMETER}=${id}`, tab.windowId);
                } catch (error) {
                    await ports.remove(key).catch(() => undefined);
                    throw error;
                }
                return {status: 'success', success: true};
            } catch {
                return {status: 'failed', success: false};
            }
        },
    }, {
        type: 'takeReaderArticle',
        async handle(message, {sender}) {
            // 只有扩展自己的工作台页面可以取回暂存；地址比较忽略查询串与片段。
            if (sender?.id !== ports.extensionId || sender.url?.split(/[?#]/u)[0] !== ports.documentUrl
                || !isReaderArticleId(message.id)) return {status: 'invalid'};
            const storage = storageKey(message.id);
            try {
                const stored = await ports.read(storage) as Partial<StoredReaderArticle> | undefined;
                const payload = typeof stored?.createdAt === 'number' && ports.now() - stored.createdAt <= READER_ARTICLE_TTL_MS
                    ? normalizeReaderArticlePayload(stored.payload) : null;
                // 取回、过期或内容失效都删除暂存，避免页面正文留在存储里。
                if (stored) await ports.remove(storage);
                if (payload) return {status: 'success', payload};
                return {status: 'missing'};
            } catch {
                return {status: 'missing'};
            }
        },
    }];
}
