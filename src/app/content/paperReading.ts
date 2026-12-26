/**
 * @file src/app/content/paperReading.ts
 * 文件职责：把 FluentRead 的阅读入口放入已适配论文站的原生访问区，并识别 arXiv 的一次性正文翻译意图。
 * 主要内容：等待静态论文标记解析完毕，为 arXiv 安装带品牌图标的独立入口并在新标签打开双语正文；对只有 PDF 的论文复用受控导航，修复 Hugging Face 客户端接管后的入口丢失，PMC 在当前正文中启动双语翻译。
 * 模块边界：仅处理页面 DOM 和导航意图；论文身份校验由共享地址模块负责，打开扩展页与开始翻译由调用方注入。
 */
import {isSameArxivPaper, readArxivPaperUrl} from '@/src/features/document-translation/core/arxivPaperUrl';
import {getPaperPdfSite, resolvePaperPdfUrl} from '@/src/features/document-translation/core/paperPdfSites';
import type {UiLanguage} from '@/src/core/i18n';
import brandIcon from '../../../public/icon/32.png?inline';
import {isPmcPaperReadingPage, mountPmcPaperReading} from './pmcPaperReading';

const readingHash = '#fluentread-bilingual';
const readingAttribute = 'data-fluentread-paper-reading';
const arxivDesktopAction = 'fluentread-arxiv-reading-action';
const arxivMobileLink = `a.mobile-submission-download[href]:not([${readingAttribute}])`;
const pdfAnchors = `.full-text ul a.download-pdf[href], #abs > ${arxivMobileLink}`;
const htmlAnchors = `.full-text a#latexml-download-link[href], #abs > ${arxivMobileLink}`;
const externalPdfControls = {
    huggingface: {selector: 'main section a.btn[href]', classes: 'btn'},
    acl: {selector: '#main .acl-paper-link-block > a.btn.btn-primary[href]', classes: 'btn btn-outline-primary'},
    cvf: {selector: '#content a[href]', classes: 'fluentread-paper-pdf-link'},
    neurips: {selector: '.paper-actions a.btn[href]', classes: 'btn btn-light btn-spacer'},
};

type ArxivPaper = NonNullable<ReturnType<typeof readArxivPaperUrl>>;

function readPaperLink(anchor: HTMLAnchorElement, source: ArxivPaper, kind: 'html' | 'pdf'): ArxivPaper | null {
    const href = anchor.getAttribute('href')!;
    try {
        const target = readArxivPaperUrl(new URL(href, source.url));
        return target?.kind === kind && isSameArxivPaper(source, target) ? target : null;
    } catch { return null; }
}

interface PaperReadingPorts {
    bilingualLabel: string;
    pdfLabel: string;
    uiLanguage?: UiLanguage;
    openPdf(url: string): Promise<boolean>;
    onPdfOpenFailed(): void;
    startBilingual(): void;
}

/** 判断当前地址是否属于任一已适配论文阅读页（arXiv、PMC 或外部 PDF 论文站）。 */
export function isPaperReadingPage(href: string): boolean {
    return Boolean(readArxivPaperUrl(href) || getPaperPdfSite(href) || isPmcPaperReadingPage(href));
}

/** 内容脚本可能在浏览器刚创建 body 时启动，论文按钮和正文还在解析。 */
export function waitForPaperReadingDom(document: Document, href: string, signal: AbortSignal): Promise<boolean> | undefined {
    if (document.readyState !== 'loading' || signal.aborted) return;
    const paper = readArxivPaperUrl(href);
    if (!getPaperPdfSite(href) && !isPmcPaperReadingPage(href)
        && (paper?.kind !== 'html' || paper.url.hash !== readingHash)) return;

    return new Promise(resolve => {
        const finish = (ready: boolean) => {
            document.removeEventListener('readystatechange', onReady);
            signal.removeEventListener('abort', onAbort);
            resolve(ready);
        };
        const onReady = () => { if (document.readyState !== 'loading') finish(true); };
        const onAbort = () => finish(false);
        document.addEventListener('readystatechange', onReady);
        signal.addEventListener('abort', onAbort, {once: true});
    });
}

function createPdfReadingLink(document: Document, href: string, signal: AbortSignal, ports: PaperReadingPorts): HTMLAnchorElement {
    // 保留原 PDF 地址供复制链接等浏览器操作，普通点击转交扩展阅读器。
    const entry = document.createElement('a');
    entry.href = href;
    entry.textContent = ports.pdfLabel;
    entry.setAttribute(readingAttribute, 'pdf');
    entry.setAttribute('translate', 'no');
    entry.addEventListener('click', async event => {
        if (!event.isTrusted) return;
        event.preventDefault();
        if (entry.hasAttribute('aria-busy')) return;
        entry.setAttribute('aria-busy', 'true');
        let opened = false;
        try { opened = await ports.openPdf(href); }
        catch { /* 扩展重载或标签页创建失败时仍允许用户重试。 */ }
        if (signal.aborted) return;
        entry.removeAttribute('aria-busy');
        if (!opened) ports.onPdfOpenFailed();
    }, {signal});
    return entry;
}

function mountArxivPaperReading(document: Document, source: ArxivPaper, signal: AbortSignal, ports: PaperReadingPorts): void {
    const html = Array.from(document.querySelectorAll<HTMLAnchorElement>(htmlAnchors), anchor => readPaperLink(anchor, source, 'html'))
        .find(target => target !== null);
    const lastMobileLink = Array.from(document.querySelectorAll<HTMLAnchorElement>(`#abs > ${arxivMobileLink}`)).at(-1);
    for (const nativePdf of document.querySelectorAll<HTMLAnchorElement>(pdfAnchors)) {
        const pdf = readPaperLink(nativePdf, source, 'pdf');
        if (!pdf) continue;
        const desktopList = nativePdf.closest('.full-text ul');
        const insertionPoint = desktopList ?? lastMobileLink!;
        if (insertionPoint.parentElement!.querySelector(`:scope > .${arxivDesktopAction}, :scope > [${readingAttribute}]`)) continue;

        const entry = html ? document.createElement('a') : createPdfReadingLink(document, pdf.url.href, signal, ports);
        if (html) {
            const destination = new URL(html.url);
            destination.hash = readingHash;
            entry.href = destination.href;
            entry.target = '_blank';
            entry.rel = 'noopener';
            entry.textContent = ports.bilingualLabel;
            entry.setAttribute(readingAttribute, 'html');
            entry.setAttribute('translate', 'no');
        }
        const icon = document.createElement('img');
        icon.className = 'fluentread-arxiv-reading-icon';
        icon.src = brandIcon;
        icon.alt = '';
        icon.setAttribute('aria-hidden', 'true');
        icon.width = 16;
        icon.height = 16;
        icon.draggable = false;
        entry.prepend(icon);
        entry.className = desktopList ? 'abs-button' : 'mobile-submission-download';
        const item = desktopList ? document.createElement('div') : entry;
        if (desktopList) {
            item.className = arxivDesktopAction;
            item.append(entry);
        }
        // arXiv 与其他扩展可继续在原生列表内维护入口，FluentRead 只拥有自己的同级节点。
        insertionPoint.after(item);
        signal.addEventListener('abort', () => item.remove(), {once: true});
    }
}

export function mountPaperReading(document: Document, href: string, signal: AbortSignal, ports: PaperReadingPorts): void {
    if (signal.aborted) return;
    if (isPmcPaperReadingPage(href)) {
        mountPmcPaperReading(document, href, signal, ports);
        return;
    }
    const arxiv = readArxivPaperUrl(href);
    if (arxiv?.kind === 'html' && document.querySelector('article.ltx_document')) {
        void import('@/src/features/document-translation/content/arxivHtmlPaperOverlay')
            .then(mod => {
                if (!signal.aborted) mod.mountArxivHtmlPaperOverlay(document, href, signal, {language: ports.uiLanguage});
            })
            .catch(error => {
                if (!signal.aborted) console.warn('[FluentRead] arXiv 正文翻译挂载失败', error);
            });
        return;
    }
    const site = getPaperPdfSite(href);
    if (!site) return;
    if (site === 'arxiv') {
        mountArxivPaperReading(document, readArxivPaperUrl(href)!, signal, ports);
        return;
    }
    if (document.querySelector(`[${readingAttribute}]`)) return;
    const {selector, classes} = externalPdfControls[site];
    const placeEntry = () => {
        for (const anchor of document.querySelectorAll<HTMLAnchorElement>(selector)) {
            let target: URL;
            try { target = new URL(anchor.getAttribute('href')!, href); }
            catch { continue; }
            const pdf = resolvePaperPdfUrl(href, target.href);
            if (!pdf) continue;
            const entry = createPdfReadingLink(document, pdf, signal, ports);
            entry.className = classes;
            // CVF 用文本括号包住原站链接，末尾插入可保留每个原站链接的完整边界。
            if (site === 'cvf') anchor.parentElement!.append(entry);
            else anchor.after(entry);
            return entry;
        }
    };
    let entry = placeEntry();
    let observer: MutationObserver | undefined;
    let probeScheduled = false;
    let probeTimer: ReturnType<typeof setTimeout> | undefined;
    let probeRafId: number | undefined;
    let missedProbes = 0;
    const maxMissedProbes = 12;
    const view = document.defaultView;
    const clearScheduledProbe = () => {
        probeScheduled = false;
        if (probeTimer !== undefined) {
            clearTimeout(probeTimer);
            probeTimer = undefined;
        }
        if (probeRafId !== undefined && view?.cancelAnimationFrame) {
            view.cancelAnimationFrame(probeRafId);
            probeRafId = undefined;
        }
    };
    const observeTarget = site === 'huggingface' ? document.body : null;
    if (observeTarget && view) {
        // Svelte 接管 SSR 节点或 SPA 路由切换时会重建原站操作组；合并连续变更并限制无结果探测次数。
        const runProbe = () => {
            probeScheduled = false;
            probeTimer = undefined;
            probeRafId = undefined;
            if (signal.aborted || entry?.isConnected) return;
            entry = placeEntry();
            if (entry) {
                missedProbes = 0;
                return;
            }
            missedProbes += 1;
            if (missedProbes >= maxMissedProbes) observer?.disconnect();
        };
        observer = new view.MutationObserver(() => {
            if (entry?.isConnected || probeScheduled) return;
            probeScheduled = true;
            if (typeof view.requestAnimationFrame === 'function') {
                probeRafId = view.requestAnimationFrame(runProbe);
            } else {
                probeTimer = setTimeout(runProbe, 0);
            }
        });
        observer.observe(observeTarget, {childList: true, subtree: true});
    }
    signal.addEventListener('abort', () => {
        clearScheduledProbe();
        observer?.disconnect();
        entry?.remove();
    }, {once: true});
}

export function consumeArxivPaperReading(window: Window, document: Document): boolean {
    if (window.location.hash !== readingHash) return false;
    const paper = readArxivPaperUrl(window.location.href);
    const referrer = readArxivPaperUrl(document.referrer);
    // 仅允许从同一篇论文的原站摘要页进入真实正文后启动，拒绝外站构造的自动翻译导航。
    if (paper?.kind !== 'html' || referrer?.kind !== 'abs' || !isSameArxivPaper(referrer, paper)
        || !document.querySelector('article.ltx_document')) return false;
    paper.url.hash = '';
    window.history.replaceState(window.history.state, '', paper.url.href);
    return true;
}
