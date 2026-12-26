/**
 * @file src/app/selection/page.ts
 * 文件职责：在浏览器原生侧边栏或兜底独立窗口中领取原生 PDF 右键选区，并以真实本页 Range 复用既有划词翻译卡片。
 * 主要内容：等待配置水合、按侧边栏标签页或一次性令牌领取选区并在侧边栏内接收后续右键的原地更新，使用模块化多语言文案展示提示与本地 file:// PDF 引导，提供一键在双语 PDF 阅读器或文档翻译页打开的动作，隐藏仅用于承载本页选区的只读原文节点；卡片继续使用现有翻译、词典、复制和朗读链路，观察自有卡片根的直接子节点，在已显示卡片自行收起时关闭视图，关闭或离开页面时取消组件请求并释放选区。
 * 模块边界：不下载或解析 PDF、不修改来源页面、不放宽普通网页选区规则；后台负责令牌与发送方身份，当前页面只把已领取文本适配成自有 DOM 选区，并以独立定时器回收已启动但未领取的结果页；不保证脚本未加载或页面冻结时的墙钟期限。
 */
import {createApp, nextTick, type Component} from 'vue';
import browser from 'webextension-polyfill';
import SelectionTranslator from '@/src/features/selection-translation/ui/SelectionTranslator.vue';
import {translateSelectionFromContextMenu} from '@/src/features/selection-translation/content/contextMenuBridge';
import {addRuntimeMessageListener} from '@/src/platform/browser/runtimeMessages';
import {config, configReady, subscribeConfig} from '@/src/services/config/store';
import {isExtensionDisabledOnSite} from '@/src/core/site-rules/subframeDomain';
import {createPdfReaderUrl} from '@/src/features/document-translation/core/public';
import {getPdfWorkspaceMessage, type PdfWorkspaceMessageKey} from '@/src/core/i18n/messages/pdfWorkspace';
import {ensureUiLanguageBundle} from '@/src/platform/i18n/uiLanguageBundles';
import {createUiI18nPlugin} from '@/src/ui/i18n';
import {ensureAppUiPortsRegistered} from '@/src/app/ui/registerUiPorts';
import {observeNativePdfSelectionCard} from './cardVisibility';
import './selection-page.css';

export const NATIVE_PDF_SELECTION_PAGE_TIMEOUT_MS = 60_000;

export interface NativePdfSelectionPayload {text: string; sourceUrl: string; title: string}
export interface NativePdfSelectionUpdate {tabId: number; token: string}
export type NativePdfSelectionAdapter = NonNullable<InstanceType<typeof SelectionTranslator>['$props']['selectionAdapter']>;
export interface NativePdfSelectionCard {translate(text: string): boolean; focus(): Promise<void> | void; dispose(): void}
export interface NativePdfSelectionPageDependencies {
    ready: Promise<unknown>;
    enabled(sourceUrl?: string): boolean;
    language?(): string | undefined;
    ensureLanguage?(language?: string): Promise<unknown>;
    openInReader?(sourceUrl?: string): void;
    subscribe?(listener: () => void): () => void;
    claim(token: string): Promise<unknown>;
    claimSidepanel?(tabId: number): Promise<unknown>;
    subscribeUpdate?(tabId: number, listener: (update: NativePdfSelectionUpdate) => void): () => void;
    mountCard(host: HTMLElement, adapter: NativePdfSelectionAdapter, dismiss: () => void): NativePdfSelectionCard | Promise<NativePdfSelectionCard>;
    close(): void;
}

/** 令牌只允许随机标识字符；裸 hash 保留兼容，原文不通过 URL 交接。 */
export function readNativePdfSelectionToken(hash: string): string | null {
    const value = hash.replace(/^#/u, '');
    const token = new URLSearchParams(value).get('token') ?? value;
    return /^[A-Za-z0-9_-]{24,128}$/u.test(token) ? token : null;
}

/** 侧边栏通过固定路径与标签页标识复用当前视图，避免重复划词重载页面。 */
export function readNativePdfSidepanelTabId(search: string): number | null {
    const params = new URLSearchParams(search);
    if (params.get('surface') !== 'sidepanel') return null;
    const raw = params.get('tab');
    if (!raw || !/^\d+$/u.test(raw)) return null;
    const tabId = Number(raw);
    return Number.isSafeInteger(tabId) && tabId >= 0 ? tabId : null;
}

/** 再次验证已领取的有限纯文本，来源上下文沿用文档页的去凭据、查询与片段规则。 */
export function parseNativePdfSelectionPayload(value: unknown): NativePdfSelectionPayload | null {
    if (!value || typeof value !== 'object') return null;
    const payload = value as Partial<NativePdfSelectionPayload>;
    if (typeof payload.text !== 'string' || !payload.text.trim() || payload.text.length > 4096
        || typeof payload.sourceUrl !== 'string' || typeof payload.title !== 'string') return null;
    try {
        const url = new URL(payload.sourceUrl);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
        url.username = ''; url.password = ''; url.search = ''; url.hash = '';
        return {text: payload.text, sourceUrl: url.href, title: payload.title.trim().slice(0, 512)};
    } catch {return null;}
}

/** 原文不可编辑，任何跨节点、脱离文档或文本被改动后的 Range 都不能成为翻译来源。 */
export function createNativePdfSelectionAdapter(source: Text, payload: NativePdfSelectionPayload, current: () => boolean): NativePdfSelectionAdapter {
    const acceptsRange = (range: Range): boolean => current() && source.isConnected && source.textContent === payload.text
        && range.startContainer === source && range.endContainer === source && !range.collapsed
        && range.startOffset >= 0 && range.endOffset <= payload.text.length && range.startOffset < range.endOffset;
    return {
        acceptsRange,
        extractText: range => acceptsRange(range) ? range.toString() : '',
        normalizeText: text => text,
        context: (range, _text, limit) => ({text: acceptsRange(range) && limit > 0 ? payload.text.slice(0, Math.min(4096, limit)) : '',
            title: payload.title, sourceUrl: payload.sourceUrl}),
        captureReading: (range, text, limit) => ({text, context: acceptsRange(range) && limit > 0 ? payload.text.slice(0, Math.min(4096, limit)) : '', sentence: text}),
        // 当前交接仅有选中文本，不伪造 PDF 页码、段落位置或材料关联。
        captureMaterial: () => undefined,
    };
}

/** 仅接收当前扩展后台发给本标签页侧边栏的新选区通知，拒绝网页或其他扩展页。 */
export function subscribeNativePdfSelectionUpdates(
    tabId: number,
    listener: (update: NativePdfSelectionUpdate) => void,
    runtime: {id?: string; getURL?(path: string): string; onMessage?: {addListener(cb: (...args: any[]) => any): void; removeListener(cb: (...args: any[]) => any): void}} | undefined = browser.runtime,
): () => void {
    if (!runtime?.id) return () => {};
    return addRuntimeMessageListener(runtime, (message: unknown, sender: {id?: string; url?: string; tab?: unknown}) => {
        if (!message || typeof message !== 'object') return undefined;
        const update = message as {type?: unknown; tabId?: unknown; token?: unknown};
        if (update.type !== 'nativePdfSelectionUpdated' || update.tabId !== tabId || typeof update.token !== 'string'
            || sender?.id !== runtime.id || sender.tab !== undefined) return undefined;
        if (sender.url !== undefined) {
            try {
                const url = new URL(sender.url);
                const extensionUrl = new URL(runtime.getURL?.('/') || '');
                if (url.origin !== extensionUrl.origin || url.host !== extensionUrl.host || url.protocol !== extensionUrl.protocol
                    || !['/background.js', '/background.html', '/_generated_background_page.html'].includes(url.pathname)) return undefined;
            } catch {return undefined;}
        }
        listener({tabId, token: update.token});
        return undefined;
    });
}

function mountExistingSelectionCard(host: HTMLElement, adapter: NativePdfSelectionAdapter, dismiss: () => void): NativePdfSelectionCard {
    const app = createApp(SelectionTranslator as Component, {selectionAdapter: adapter, onFocusedCardDismiss: dismiss});
    let stopVisibility: (() => void) | undefined;
    try {
        ensureAppUiPortsRegistered();
        app.use(createUiI18nPlugin({documentRoot: host, documentTitleKey: 'contextMenu.translateSelection'}));
        app.mount(host);
        const root = host.querySelector<HTMLElement>('.fr-selection-translator-root');
        if (root) stopVisibility = observeNativePdfSelectionCard(root, dismiss);
    } catch (error) {app.unmount(); throw error;}
    return {translate: translateSelectionFromContextMenu, async focus() {
        await nextTick();
        const card = host.querySelector<HTMLElement>('.fr-translation-tooltip');
        if (card) {card.tabIndex = -1; card.focus({preventScroll: true});}
    }, dispose: () => {stopVisibility?.(); app.unmount();}};
}

function defaultOpenInReader(url?: string): void {
    const documentUrl = browser.runtime.getURL('/document.html');
    const targetUrl = url ? createPdfReaderUrl(documentUrl, url) : documentUrl;
    if (typeof browser.tabs?.create === 'function') void browser.tabs.create({url: targetUrl});
    else window.open?.(targetUrl, '_blank', 'noopener,noreferrer');
}

/** 依赖端口仅用于页面生命周期验证；生产始终装配同一配置客户端与 SelectionTranslator。 */
export function mountNativePdfSelectionApp(selector: string, dependencies: NativePdfSelectionPageDependencies = {
    ready: configReady,
    enabled: sourceUrl => config.on !== false && config.disableSelectionTranslator !== true && config.selectionTranslatorMode !== 'disabled'
        && (!sourceUrl || !isExtensionDisabledOnSite(sourceUrl, config.disabledExtensionDomains)),
    language: () => config.uiLanguage,
    ensureLanguage: language => ensureUiLanguageBundle(language),
    openInReader: defaultOpenInReader,
    subscribe: listener => subscribeConfig(listener),
    claim: token => browser.runtime.sendMessage({type: 'claimNativePdfSelection', token}),
    claimSidepanel: tabId => browser.runtime.sendMessage({type: 'claimNativePdfSelection', tabId}),
    subscribeUpdate: (tabId, listener) => subscribeNativePdfSelectionUpdates(tabId, listener),
    mountCard: mountExistingSelectionCard,
    close: () => window.close(),
}): {ready: Promise<void>; dispose(): void} {
    const root = document.querySelector<HTMLElement>(selector);
    if (!root) throw new Error('找不到划词翻译窗口');
    const sidepanelTabId = readNativePdfSidepanelTabId(window.location.search);
    root.classList.add('native-pdf-selection-page');
    if (sidepanelTabId !== null) root.classList.add('native-pdf-selection-page--sidepanel');
    const token = sidepanelTabId === null ? readNativePdfSelectionToken(window.location.hash) : null;
    const hashError = sidepanelTabId === null ? new URLSearchParams(window.location.hash.replace(/^#/u, '')).get('error') : null;
    const tooLong = hashError === 'too-long';
    const localPdf = hashError === 'local-pdf';
    if (window.location.hash) window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    const messageText = (key: PdfWorkspaceMessageKey) => getPdfWorkspaceMessage(dependencies.language?.() ?? config.uiLanguage, key);
    let disposed = false;
    let receivedPayload = false;
    let claimTimer: ReturnType<typeof setTimeout> | undefined;
    const cancelClaimTimer = () => {
        if (claimTimer !== undefined) clearTimeout(claimTimer);
        claimTimer = undefined;
    };
    let card: NativePdfSelectionCard | null = null;
    let cardHost: HTMLElement | null = null;
    let openReaderButton: HTMLButtonElement | null = null;
    let sourceUrl: string | null = null;
    let generation = 0;
    let loadGeneration = 0;
    let unsubscribe: (() => void) | undefined;
    let unsubscribeUpdate: (() => void) | undefined;
    let range: Range | null = null;
    let source: Text | null = null;
    const releaseCard = () => {
        generation += 1;
        card?.dispose(); card = null;
        cardHost = null; openReaderButton = null; sourceUrl = null;
        const selection = window.getSelection();
        if (source && selection?.containsNode(source, true)) selection.removeAllRanges();
        range?.detach(); range = null; source = null;
    };
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        cancelClaimTimer();
        window.removeEventListener('pagehide', dispose);
        document.removeEventListener('pointerdown', keepSourcePassive, true);
        document.removeEventListener('pointerup', keepSourcePassive, true);
        unsubscribe?.(); unsubscribe = undefined;
        unsubscribeUpdate?.(); unsubscribeUpdate = undefined;
        releaseCard();
        root.replaceChildren();
    };
    const close = () => {if (disposed) return; dispose(); dependencies.close();};
    const openDocumentReader = (url?: string) => {
        (dependencies.openInReader ?? defaultOpenInReader)(url);
    };
    const showMessage = (message: string, options?: {showOpenDocumentPage?: boolean}) => {
        releaseCard();
        const status = document.createElement('p'); status.className = 'native-pdf-selection-status'; status.setAttribute('role', 'status'); status.textContent = message;
        const nodes: HTMLElement[] = [status];
        if (options?.showOpenDocumentPage) {
            const openDoc = document.createElement('button');
            openDoc.className = 'native-pdf-selection-open-reader';
            openDoc.type = 'button';
            openDoc.textContent = messageText('nativePdfSelection.openDocumentPage');
            openDoc.addEventListener('click', () => openDocumentReader());
            nodes.push(openDoc);
        }
        const exit = document.createElement('button'); exit.className = 'native-pdf-selection-exit'; exit.type = 'button'; exit.textContent = messageText(sidepanelTabId !== null ? 'nativePdfSelection.closeSidepanel' : 'nativePdfSelection.closeWindow'); exit.addEventListener('click', close, {once: true});
        nodes.push(exit);
        root.replaceChildren(...nodes);
    };
    // 来源摘要仅提供本页 Range，不能让卡片的外部点击监听把结果视图留成空白；显式打开阅读器按钮保持可点击。
    const keepSourcePassive = (event: Event) => {
        const target = event.target as Node | null;
        if (openReaderButton && target && openReaderButton.contains(target)) return;
        if (card && cardHost && !cardHost.contains(target)) {event.preventDefault(); event.stopImmediatePropagation();}
    };
    const ensureCurrentLanguage = async () => {
        await (dependencies.ensureLanguage ?? ensureUiLanguageBundle)(dependencies.language?.() ?? config.uiLanguage);
    };
    const loadSelection = async (claimPayload: () => Promise<unknown>, isLiveUpdate: boolean) => {
        const currentLoad = ++loadGeneration;
        try {
            await dependencies.ready;
            await ensureCurrentLanguage();
            if (disposed || currentLoad !== loadGeneration) return;
            if (!dependencies.enabled()) {showMessage(messageText('nativePdfSelection.disabled')); return;}
            const claimed = await claimPayload();
            if (disposed || currentLoad !== loadGeneration) return;
            const claimedError = claimed && typeof claimed === 'object' ? (claimed as {error?: unknown}).error : undefined;
            if (claimedError === 'too-long') {
                receivedPayload = true;
                cancelClaimTimer();
                showMessage(messageText('nativePdfSelection.tooLong'));
                return;
            }
            if (claimedError === 'local-pdf') {
                receivedPayload = true;
                cancelClaimTimer();
                showMessage(messageText('nativePdfSelection.localPdfHint'), {showOpenDocumentPage: true});
                return;
            }
            const payload = parseNativePdfSelectionPayload(claimed);
            if (!payload) {
                if (isLiveUpdate && card) return;
                showMessage(messageText('nativePdfSelection.expired'));
                return;
            }
            receivedPayload = true;
            cancelClaimTimer();
            if (!dependencies.enabled(payload.sourceUrl)) {showMessage(messageText('nativePdfSelection.siteDisabled')); return;}
            releaseCard();
            const heading = document.createElement('header'); heading.className = 'native-pdf-selection-source'; heading.setAttribute('data-i18n-ignore', '');
            const origin = document.createElement('small'); origin.textContent = payload.title || new URL(payload.sourceUrl).hostname; origin.title = payload.sourceUrl;
            const openReader = document.createElement('button');
            openReader.className = 'native-pdf-selection-open-reader';
            openReader.type = 'button';
            openReader.textContent = messageText('nativePdfSelection.openInReader');
            openReader.addEventListener('click', () => openDocumentReader(payload.sourceUrl));
            openReaderButton = openReader;
            const quote = document.createElement('p'); quote.setAttribute('aria-label', messageText('nativePdfSelection.selectedSourceAria')); quote.setAttribute('contenteditable', 'false');
            source = document.createTextNode(payload.text); quote.append(source); heading.append(origin, openReader, quote);
            const host = document.createElement('section'); host.id = 'fluent-read-selection-translator-container'; host.className = 'native-pdf-selection-card';
            root.replaceChildren(heading, host);
            cardHost = host; sourceUrl = payload.sourceUrl;
            const adapter = createNativePdfSelectionAdapter(source, payload, () => !disposed && currentLoad === loadGeneration);
            const requestGeneration = generation;
            const mounted = await dependencies.mountCard(host, adapter, close);
            if (disposed || requestGeneration !== generation || currentLoad !== loadGeneration) {mounted.dispose(); return;}
            card = mounted;
            if (!dependencies.enabled(payload.sourceUrl)) {showMessage(messageText('nativePdfSelection.siteDisabled')); return;}
            const selection = window.getSelection();
            if (!selection) {showMessage(messageText('nativePdfSelection.cannotOpenSelection')); return;}
            range = document.createRange(); range.selectNodeContents(source);
            selection.removeAllRanges(); selection.addRange(range);
            if (!card.translate(payload.text)) {showMessage(messageText('nativePdfSelection.cannotOpenSelection')); return;}
            await card.focus();
        } catch {
            if (!disposed && currentLoad === loadGeneration) showMessage(messageText('nativePdfSelection.cannotOpenGeneric'));
        }
    };
    // 页面定时器独立于 MV3 后台；配置水合或 claim 卡住时也能退出。
    // 不存正文或票据；已交付后的卡片生命周期仍由现有逻辑管理。
    if ((sidepanelTabId !== null || token) && !tooLong && !localPdf) claimTimer = setTimeout(() => {
        if (!receivedPayload) close();
    }, NATIVE_PDF_SELECTION_PAGE_TIMEOUT_MS);
    showMessage(messageText('nativePdfSelection.opening'));
    window.addEventListener('pagehide', dispose);
    document.addEventListener('pointerdown', keepSourcePassive, true);
    document.addEventListener('pointerup', keepSourcePassive, true);
    unsubscribe = dependencies.subscribe?.(() => {
        if (!disposed && sourceUrl && !dependencies.enabled(sourceUrl)) showMessage(messageText('nativePdfSelection.siteDisabled'));
    });
    if (sidepanelTabId !== null) {
        unsubscribeUpdate = dependencies.subscribeUpdate?.(sidepanelTabId, update => {
            if (!disposed) void loadSelection(() => dependencies.claim(update.token), true);
        });
    }
    const ready = (async () => {
        if (sidepanelTabId !== null) {
            const claimInitial = dependencies.claimSidepanel ?? ((tabId: number) => dependencies.claim(String(tabId)));
            await loadSelection(() => claimInitial(sidepanelTabId), false);
            return;
        }
        if (!token) {
            try {
                await dependencies.ready;
                await ensureCurrentLanguage();
                if (disposed) return;
                if (localPdf) {showMessage(messageText('nativePdfSelection.localPdfHint'), {showOpenDocumentPage: true}); return;}
                showMessage(messageText(tooLong ? 'nativePdfSelection.tooLong' : 'nativePdfSelection.expired'));
            } catch {
                if (!disposed) showMessage(messageText('nativePdfSelection.cannotOpenGeneric'));
            }
            return;
        }
        await loadSelection(() => dependencies.claim(token), false);
    })();
    return {ready, dispose};
}
