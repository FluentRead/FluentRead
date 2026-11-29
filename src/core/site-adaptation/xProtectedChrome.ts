/**
 * @file src/core/site-adaptation/xProtectedChrome.ts
 * 文件职责：在正文与全节点范围下统一保护 X / Twitter 的作者用户名、@handle、行内 @ 提及以及帖子时间戳与浏览量元数据，防止误译昵称或关键界面位置。
 * 主要内容：提供有界只读 DOM 核验函数 classifyXProtectedChromeElement 与适配器装饰器 withXProtectedChrome；仅在内部单段个人主页链接与同一紧凑头部或侧栏卡片内的同句柄 @handle（或头像 alt）成对出现时保护作者显示名，并保护精确 @handle 链接（正文内仅保原文不切碎帖子、正文外整树裁剪）及状态时间/浏览量链接；绝不覆盖正文 [dir="auto"]/tweetText/UserDescription/blockquote，也不触碰外链或无配对样式。
 * 模块边界：纯 core 站点适配保护模块，不修改宿主 DOM、不读取全局配置或网络；用户禁用或同名覆盖 x-protected-chrome 时自动撤销该内置能力。
 */

import type {AdapterContext, TranslationSiteAdapter} from '../translation/types';

export type XProtectedChromeKind = 'author' | 'mention' | 'metadata';

const OWNED_SELECTOR = '[data-fr-translation-owned="true"]';
const PROSE_ANCESTOR_SELECTOR = '[dir="auto"], [data-testid="tweetText"], [data-testid="UserDescription"], blockquote';
const PROFILE_HREF_PATTERN = /^\/([A-Za-z0-9_]{1,32})\/?(?:[?#].*)?$/u;
const PURE_HANDLE_TEXT_PATTERN = /^@[A-Za-z0-9_]{1,32}$/u;
const STATUS_HREF_PATTERN = /^\/[A-Za-z0-9_]{1,32}\/status\/\d+(?:\/analytics)?\/?(?:[?#].*)?$/u;
const CONTAINER_STOP_TAGS = new Set(['article', 'section', 'li', 'main', 'aside', 'header', 'nav', 'body', 'html']);
const RESERVED_X_ROUTES = new Set([
    'home', 'explore', 'notifications', 'messages', 'i', 'search', 'settings', 'compose',
    'hashtag', 'tos', 'privacy', 'jobs', 'lists', 'bookmarks', 'communities', 'premium',
    'grok', 'login', 'logout', 'signup', 'intent', 'share', 'download', 'about', 'help',
]);
const STATUS_VIEW_LABEL_PATTERN = /(?:浏览量|瀏覽量|views?|件の表示|조회수|vues|aufrufe|visualizaciones|visualizações|просмотры)/iu;
const STATUS_TIMESTAMP_PATTERN = /^(?:(?:\d{1,2}:\d{2}(?:\s*[AP]M)?(?:\s*[·•]\s*)?)?(?:\d{4}[-年/.]\d{1,2}[-月/.]\d{1,2}日?|\d{1,2}月\d{1,2}日|[A-Z][a-z]{2}\s+\d{1,2}(?:,\s*\d{4})?)|\d+\s*(?:秒|分钟|分鐘|小时|小時|天|周|週|个月|個月|年|[smhdwy]|min|hr|sec)s?)$/iu;

const MAX_TEXT_NODES = 64;
const MAX_PAIR_ANCESTORS = 4;
const MAX_SCAN_NODES = 96;

/** 沿有界子树跳过当前节点并步进到下一个待扫描节点。 */
function nextNodeAfter(node: Node, root: Element): Node | null {
    let current: Node = node;
    while (current !== root && !current.nextSibling) {
        current = current.parentNode!;
    }
    return current !== root ? current.nextSibling : null;
}

/** 有界读取元素原生文本，跳过扩展自有译文节点。 */
function readNativeText(root: Element, maxNodes = MAX_TEXT_NODES): string {
    let text = '';
    let node: Node | null = root.firstChild;
    let visited = 0;
    while (node && node !== root) {
        if (++visited > maxNodes) break;
        if (node.nodeType === 1 && (node as Element).matches(OWNED_SELECTOR)) {
            node = nextNodeAfter(node, root);
            continue;
        }
        if (node.nodeType === 3) text += node.textContent!;
        if (node.nodeType === 1 && node.firstChild) {
            node = node.firstChild;
            continue;
        }
        node = nextNodeAfter(node, root);
    }
    return text.replace(/\s+/gu, ' ').trim();
}

function compactLower(value: string): string {
    return value.replace(/\s+/gu, '').toLowerCase();
}

function extractProfileHandle(href: string): string | null {
    const match = PROFILE_HREF_PATTERN.exec(href);
    if (!match) return null;
    const handle = match[1]!.toLowerCase();
    return RESERVED_X_ROUTES.has(handle) ? null : handle;
}

/** 在有界容器内查找与当前主页链接同句柄的 @handle 文本或头像 alt 佐证，跳过当前链接与正文子树。 */
function containerHasPairedHandle(container: Element, anchor: Element, expectedHandle: string): boolean {
    const target = `@${expectedHandle}`;
    let node: Node | null = container.firstChild;
    let visited = 0;
    while (node && node !== container) {
        if (++visited > MAX_SCAN_NODES) return false;
        if (node === anchor
            || (node.nodeType === 1
                && ((node as Element).matches(OWNED_SELECTOR) || (node as Element).matches(PROSE_ANCESTOR_SELECTOR)))) {
            node = nextNodeAfter(node, container);
            continue;
        }
        if (node.nodeType === 1) {
            const el = node as Element;
            if (el.localName === 'img') {
                const alt = el.getAttribute('alt');
                if (alt && compactLower(alt) === target && el.closest('.x-avatar, [data-testid^="UserAvatar-Container-"]')) {
                    return true;
                }
            } else if (el.localName === 'a') {
                const siblingHref = el.getAttribute('href')?.trim() ?? '';
                if (extractProfileHandle(siblingHref) === expectedHandle && compactLower(readNativeText(el, 16)) === target) {
                    return true;
                }
            } else if (el.childElementCount === 0 && compactLower(readNativeText(el, 8)) === target) {
                return true;
            }
            if (el.firstChild) {
                node = el.firstChild;
                continue;
            }
        }
        node = nextNodeAfter(node, container);
    }
    return false;
}

function hasPairedHandleProof(anchor: Element, handle: string): boolean {
    const target = `@${handle}`;
    // 侧栏「相关用户」中同一 <a> 内同时包含显示名与 @handle 子元素。
    if (anchor.childElementCount >= 2) {
        for (const child of Array.from(anchor.children)) {
            if (child.matches(OWNED_SELECTOR)) continue;
            if (compactLower(readNativeText(child, 16)) === target) return true;
        }
    }
    let container = anchor.parentElement;
    for (let depth = 0; container && depth < MAX_PAIR_ANCESTORS; depth += 1) {
        if (CONTAINER_STOP_TAGS.has(container.localName) || container.getAttribute('role') === 'dialog') break;
        if (containerHasPairedHandle(container, anchor, handle)) return true;
        container = container.parentElement;
    }
    return false;
}

/** 核验个人主页头部等无 <a> 包裹的显示名节点：自身短文本且相邻兄弟为纯 @handle。 */
function isUnlinkedProfileName(element: Element): boolean {
    if (!['h1', 'h2', 'div', 'span'].includes(element.localName)) return false;
    const text = readNativeText(element, 16);
    if (!text || text.length > 50 || PURE_HANDLE_TEXT_PATTERN.test(compactLower(text))) return false;
    let current: Element | null = element;
    for (let depth = 0; current && depth < 2; depth += 1) {
        const sibling = current.nextElementSibling;
        if (sibling && !sibling.matches(OWNED_SELECTOR) && !sibling.matches(PROSE_ANCESTOR_SELECTOR)
            && PURE_HANDLE_TEXT_PATTERN.test(compactLower(readNativeText(sibling, 16)))) {
            return true;
        }
        current = current.parentElement;
        if (current && (CONTAINER_STOP_TAGS.has(current.localName) || current.getAttribute('role') === 'dialog')) break;
    }
    return false;
}

/** 分类 X 页面上的作者名、@handle 与状态元数据链接；普通正文或无配对链接返回 null。 */
export function classifyXProtectedChromeElement(element: Element): XProtectedChromeKind | null {
    if (element.closest(OWNED_SELECTOR)) return null;
    const insideProse = Boolean(element.closest(PROSE_ANCESTOR_SELECTOR));
    const anchor = element.closest('a[href]');
    if (!anchor) {
        return !insideProse && isUnlinkedProfileName(element) ? 'author' : null;
    }
    const href = anchor.getAttribute('href')!.trim();

    const handle = extractProfileHandle(href);
    if (handle) {
        const text = readNativeText(anchor);
        if (compactLower(text) === `@${handle}`) return 'mention';
        if (!insideProse && text.length > 0 && !anchor.querySelector(PROSE_ANCESTOR_SELECTOR) && hasPairedHandleProof(anchor, handle)) {
            return 'author';
        }
        return null;
    }

    if (!insideProse && STATUS_HREF_PATTERN.test(href)) {
        if (href.endsWith('/analytics')) return 'metadata';
        if (anchor.closest('.x-middot-group') || anchor.hasAttribute('data-base-ui-tooltip-trigger')) {
            const text = readNativeText(anchor, 32);
            if (text.length > 0 && text.length <= 40
                && (STATUS_VIEW_LABEL_PATTERN.test(text) || STATUS_TIMESTAMP_PATTERN.test(text))) {
                return 'metadata';
            }
        }
    }
    return null;
}

/** 为 X 通用保护规则附加语义级作者/句柄/元数据保护；正文内 @mention 仅保留原文而不拆碎句子。 */
export function withXProtectedChrome(adapter: TranslationSiteAdapter): TranslationSiteAdapter {
    const wrapped = Object.create(Object.getPrototypeOf(adapter), Object.getOwnPropertyDescriptors(adapter)) as TranslationSiteAdapter;
    wrapped.decide = (element: Element, context: AdapterContext) => {
        if (adapter.matches(context.url)) {
            const kind = classifyXProtectedChromeElement(element);
            if (kind === 'author' || kind === 'metadata') {
                return {kind: 'prune-subtree', reason: `x-protected-chrome:${kind}`};
            }
            if (kind === 'mention' && !element.closest(PROSE_ANCESTOR_SELECTOR)) {
                return {kind: 'prune-subtree', reason: 'x-protected-chrome:mention'};
            }
        }
        return adapter.decide(element, context);
    };
    wrapped.shouldStayOriginal = (element: Element, context: AdapterContext) => (
        (adapter.matches(context.url) && classifyXProtectedChromeElement(element) !== null)
        || adapter.shouldStayOriginal?.(element, context) === true
    );
    return wrapped;
}
