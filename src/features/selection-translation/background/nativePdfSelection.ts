/**
 * @file src/features/selection-translation/background/nativePdfSelection.ts
 * 文件职责：把原生 PDF 右键选区暂存为仅能由本次结果侧边栏或独立窗口/标签页兑换的一次性票据。
 * 主要内容：校验显式菜单输入，以六十秒和十六条限制管理票据及未完成视图打开；侧边栏路径同步发起原生面板打开并在已有面板时推送更新，独立窗口/标签页路径等待目标身份落地；兑换时核对扩展页面、顶层框架与发送方归属，拒绝重放并清除失效正文。
 * 模块边界：不读取原生 PDF DOM、不下载文件、不调用翻译或磁盘存储；侧边栏、窗口、消息推送、随机数与时钟均由应用层注入。
 */
import {normalizeOnlinePdfUrl} from '@/src/features/document-translation/core/public';

export interface NativePdfSelectionInput {text: string; sourceUrl: string; title: string;}
export interface NativePdfSidepanelInput extends NativePdfSelectionInput {tabId: number;}
export type NativePdfSelectionClaimResult = NativePdfSelectionInput | {error: 'too-long' | 'local-pdf'};
export interface NativePdfSelectionClaimRequest {token?: unknown; tabId?: unknown;}
export interface NativePdfSelectionSender {id?: string; url?: string; frameId?: number; tab?: {id?: number; windowId?: number};}
export interface NativePdfSidepanelOpenOptions {tabId: number; path: string; url: string; token: string;}
interface ResultWindow {id?: number; tabs?: Array<{id?: number; windowId?: number}>;}
export interface NativePdfSelectionDependencies {
    extensionId: string;
    resultUrl: string;
    now(): number;
    wallNow(): number;
    randomToken(): string;
    openWindow(options: {url: string; type: 'popup'; width: number; height: number}): Promise<ResultWindow>;
    openSidepanel?(options: NativePdfSidepanelOpenOptions): Promise<void>;
    notifySidepanel?(options: {tabId: number; token: string}): void;
}
export const NATIVE_PDF_SELECTION_TTL_MS = 60_000;
export const NATIVE_PDF_SELECTION_MAX_PENDING = 16;
const validId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** 原文只去掉首尾空白；不猜测排版连字符或改写段落，以菜单原文为准。 */
export function createNativePdfSelectionBridge(dependencies: NativePdfSelectionDependencies) {
    interface Ticket {
        surface: 'popup' | 'sidepanel';
        input: NativePdfSelectionInput | null;
        error?: 'too-long' | 'local-pdf';
        expiresAt: number;
        wallExpiresAt: number;
        ready: Promise<boolean>;
        cancel(): void;
        timer?: ReturnType<typeof setTimeout>;
        target?: {windowId?: number; tabId?: number};
        sidepanelTabId?: number;
    }
    const tickets = new Map<string, Ticket>();
    let unfinishedCreations = 0;
    const page = dependencies.resultUrl.split(/[?#]/u)[0];
    const pagePath = new URL(page).pathname.replace(/^\/+/u, '');
    const discard = (token: string, ticket: Ticket) => {
        tickets.delete(token); clearTimeout(ticket.timer); ticket.input = null; ticket.cancel();
    };
    const expired = (ticket: Ticket) => ticket.expiresAt <= dependencies.now() || ticket.wallExpiresAt <= dependencies.wallNow();
    const prune = () => {for (const [token, ticket] of tickets) if (expired(ticket)) discard(token, ticket);};
    const scheduleExpiry = (token: string, ticket: Ticket): void => {
        ticket.timer = setTimeout(() => {
            if (tickets.get(token) !== ticket) return;
            // 到期后页面可能已经被用户导航，清除正文但不主动关闭已创建窗口。
            if (expired(ticket)) discard(token, ticket);
            else scheduleExpiry(token, ticket);
        }, Math.min(2_147_483_647, Math.max(0, Math.min(ticket.expiresAt - dependencies.now(), ticket.wallExpiresAt - dependencies.wallNow()))));
    };
    return {
        async open(input: NativePdfSelectionInput): Promise<boolean> {
            const text = typeof input.text === 'string' ? input.text.trim() : '';
            const sourceUrl = typeof input.sourceUrl === 'string' ? normalizeOnlinePdfUrl(input.sourceUrl) : null;
            if (!text || text.length > 4096 || !sourceUrl || typeof input.title !== 'string') return false;
            prune();
            if (unfinishedCreations >= NATIVE_PDF_SELECTION_MAX_PENDING) return false;
            const token = dependencies.randomToken();
            if (!/^[a-f0-9]{32}$/u.test(token) || tickets.has(token)) return false;
            if (tickets.size >= NATIVE_PDF_SELECTION_MAX_PENDING) {const [oldToken, oldTicket] = tickets.entries().next().value!; discard(oldToken, oldTicket);}
            let cancel!: () => void;
            const cancelled = new Promise<boolean>(resolve => {cancel = () => resolve(false);});
            const ticket: Ticket = {surface: 'popup', input: {text, sourceUrl, title: input.title.trim().slice(0, 512)}, expiresAt: dependencies.now() + NATIVE_PDF_SELECTION_TTL_MS,
                wallExpiresAt: dependencies.wallNow() + NATIVE_PDF_SELECTION_TTL_MS, ready: Promise.resolve(false), cancel};
            tickets.set(token, ticket);
            scheduleExpiry(token, ticket);
            const creation = Promise.resolve().then(async () => {
                if (tickets.get(token) !== ticket || expired(ticket) || unfinishedCreations >= NATIVE_PDF_SELECTION_MAX_PENDING) return null;
                unfinishedCreations += 1;
                try {return await dependencies.openWindow({url: `${page}#${new URLSearchParams({token})}`, type: 'popup', width: 520, height: 680});}
                finally {unfinishedCreations -= 1;}
            }).then(window => {
                if (!window) return false;
                const firstTab = window.tabs?.[0];
                const windowId = validId(window.id) ? window.id : undefined;
                const tabId = validId(firstTab?.id) ? firstTab.id : undefined;
                if (windowId === undefined && tabId === undefined) return false;
                ticket.target = {...(windowId !== undefined ? {windowId} : {}), ...(tabId !== undefined ? {tabId} : {})};
                if (tickets.get(token) !== ticket || expired(ticket)) return false;
                return true;
            }).catch(() => false);
            ticket.ready = Promise.race([creation, cancelled]);
            const opened = await ticket.ready;
            if (!opened && tickets.get(token) === ticket) discard(token, ticket);
            return opened;
        },
        async openSidepanel(input: NativePdfSidepanelInput): Promise<boolean> {
            const text = typeof input.text === 'string' ? input.text.trim() : '';
            const sourceUrl = typeof input.sourceUrl === 'string' ? normalizeOnlinePdfUrl(input.sourceUrl) : null;
            if (typeof dependencies.openSidepanel !== 'function' || !validId(input.tabId) || !text || !sourceUrl || typeof input.title !== 'string') return false;
            const tooLong = text.length > 4096;
            prune();
            if (unfinishedCreations >= NATIVE_PDF_SELECTION_MAX_PENDING) return false;
            const token = dependencies.randomToken();
            if (!/^[a-f0-9]{32}$/u.test(token) || tickets.has(token)) return false;
            for (const [existingToken, existingTicket] of tickets) {
                if (existingTicket.surface === 'sidepanel' && existingTicket.sidepanelTabId === input.tabId) discard(existingToken, existingTicket);
            }
            if (tickets.size >= NATIVE_PDF_SELECTION_MAX_PENDING) {const [oldToken, oldTicket] = tickets.entries().next().value!; discard(oldToken, oldTicket);}
            let cancel!: () => void;
            const cancelled = new Promise<boolean>(resolve => {cancel = () => resolve(false);});
            const ticket: Ticket = {
                surface: 'sidepanel',
                sidepanelTabId: input.tabId,
                input: tooLong ? null : {text, sourceUrl, title: input.title.trim().slice(0, 512)},
                ...(tooLong ? {error: 'too-long' as const} : {}),
                expiresAt: dependencies.now() + NATIVE_PDF_SELECTION_TTL_MS,
                wallExpiresAt: dependencies.wallNow() + NATIVE_PDF_SELECTION_TTL_MS,
                ready: Promise.resolve(false),
                cancel,
            };
            tickets.set(token, ticket);
            scheduleExpiry(token, ticket);
            const query = `surface=sidepanel&tab=${input.tabId}`;
            unfinishedCreations += 1;
            let opening: Promise<void>;
            // 在同一次菜单点击内同步发起面板打开，保留浏览器用户激活手势。
            try {opening = Promise.resolve(dependencies.openSidepanel({tabId: input.tabId, path: `${pagePath}?${query}`, url: `${page}?${query}`, token}));}
            catch (error) {opening = Promise.reject(error);}
            const creation = opening.then(() => tickets.get(token) === ticket && !expired(ticket), () => false)
                .finally(() => {unfinishedCreations -= 1;});
            ticket.ready = Promise.race([creation, cancelled]);
            dependencies.notifySidepanel?.({tabId: input.tabId, token});
            const opened = await ticket.ready;
            if (!opened && tickets.get(token) === ticket) discard(token, ticket);
            return opened;
        },
        async claim(request: unknown, sender: NativePdfSelectionSender | undefined): Promise<NativePdfSelectionClaimResult | null> {
            prune();
            if (sender?.id !== dependencies.extensionId || typeof sender.url !== 'string'
                || sender.url.split(/[?#]/u)[0] !== page) return null;
            let token: string | undefined;
            let ticket: Ticket | undefined;
            if (typeof request === 'string') {
                token = request;
                ticket = tickets.get(token);
            } else if (request && typeof request === 'object') {
                const query = request as NativePdfSelectionClaimRequest;
                if (typeof query.token === 'string') {
                    token = query.token;
                    ticket = tickets.get(token);
                } else if (validId(query.tabId)) {
                    for (const [candidateToken, candidateTicket] of tickets) {
                        if (candidateTicket.surface === 'sidepanel' && candidateTicket.sidepanelTabId === query.tabId) {
                            token = candidateToken;
                            ticket = candidateTicket;
                            break;
                        }
                    }
                }
            }
            if (!token || !ticket) return null;
            if (ticket.surface === 'popup') {
                if (sender.frameId !== 0) return null;
            } else if (sender.tab !== undefined || (sender.frameId !== undefined && sender.frameId !== 0)) {
                return null;
            }
            if (!await ticket.ready || tickets.get(token) !== ticket) return null;
            if (expired(ticket)) {discard(token, ticket); return null;}
            if (ticket.surface === 'popup') {
                const target = ticket.target!;
                if ((target.windowId !== undefined && sender.tab?.windowId !== target.windowId)
                    || (target.tabId !== undefined && sender.tab?.id !== target.tabId)) return null;
            }
            const result: NativePdfSelectionClaimResult = ticket.error ? {error: ticket.error} : {...ticket.input!};
            tickets.delete(token); clearTimeout(ticket.timer); ticket.input = null; ticket.cancel();
            return result;
        },
    };
}
