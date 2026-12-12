/**
 * @file tests/readerMode.test.ts
 * 文件职责：验证阅读器模式的最小链路与安全加固——当前页正文的提取与白名单清洗、载荷校验与 HTML 文件封装、后台两次握手（暂存并打开工作台、凭标识取回）以及命令面板动作的接入。
 * 主要内容：覆盖 Defuddle 提取结果中的脚本、base/template/math 等高危元素、事件属性、协议白名单与 srcset 候选清洗；载荷字段与来源地址校验；后台处理器的发送者校验、站点禁用、存储失败、过期暂存与仅工作台页面可取回；命令面板在提供端口时显示命令并转调。
 * 模块边界：只注入提取器、存储与打开工作台的替身，不发起真实网络请求，不访问真实扩展存储。
 */
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createDocumentNavigationHandlers, createReaderArticleHandlers} from '@/src/app/background/documentNavigation';
import {createBackgroundMessageRouter} from '@/src/services/messaging/backgroundRouter';
import {
    createReaderArticleFile,
    isReaderArticleId,
    normalizeReaderArticlePayload,
    READER_ARTICLE_MAX_HTML_CHARACTERS,
    READER_ARTICLE_PARAMETER,
} from '@/src/features/document-translation/core/webArticle';
import {captureReaderArticle, sanitizeReaderArticleHtml} from '@/src/features/document-translation/content/readerArticleCapture';
import {buildDefaultCommandCatalog, type CommandCatalogContext} from '@/src/features/command-palette/core';
import {loadReadablePageExtractor} from '@/src/services/translation/context/readableExtractor';

const config = vi.hoisted(() => ({on: true, disabledExtensionDomains: [] as string[]}));
vi.mock('@/src/services/config/store', () => ({config, configReady: Promise.resolve()}));
vi.mock('@/src/services/translation/context/readableExtractor', () => ({loadReadablePageExtractor: vi.fn()}));

const extractor = vi.mocked(loadReadablePageExtractor);
const validId = 'a'.repeat(32);
const payload = {title: 'A readable article', html: '<p>Hello world</p>', url: 'https://example.com/post'};
const pageSender = {id: 'fluentread', url: 'https://example.com/post?utm=1#top', frameId: 0, tab: {id: 7, windowId: 2}};
const documentUrl = 'chrome-extension://fluentread/document.html';
const documentSender = {id: 'fluentread', url: `${documentUrl}?${READER_ARTICLE_PARAMETER}=${validId}`};

afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

describe('阅读器载荷契约', () => {
    it('accepts only lowercase 32-digit hexadecimal stash ids', () => {
        expect(isReaderArticleId(validId)).toBe(true);
        expect(isReaderArticleId(validId.toUpperCase())).toBe(false);
        expect(isReaderArticleId(validId.slice(1))).toBe(false);
        expect(isReaderArticleId(undefined)).toBe(false);
    });

    it('normalizes a bounded payload and rejects empty, oversized or foreign payloads', () => {
        expect(normalizeReaderArticlePayload({...payload, title: '  Padded  '})).toEqual({...payload, title: 'Padded'});
        expect(normalizeReaderArticlePayload({...payload, title: '   '})).toBeNull();
        expect(normalizeReaderArticlePayload({...payload, html: '  '})).toBeNull();
        expect(normalizeReaderArticlePayload({...payload, html: 'x'.repeat(READER_ARTICLE_MAX_HTML_CHARACTERS + 1)})).toBeNull();
        expect(normalizeReaderArticlePayload({...payload, url: 'javascript:alert(1)'})).toBeNull();
        expect(normalizeReaderArticlePayload({...payload, title: 42})).toBeNull();
        expect(normalizeReaderArticlePayload(null)).toBeNull();
    });

    it('wraps the payload in a standalone HTML file with an escaped title', async () => {
        const file = createReaderArticleFile({...payload, title: 'a/b:c*?<d>|e'});
        expect(file.name).toBe('a_b_c___d__e.html');
        expect(file.type).toBe('text/html;charset=utf-8');
        const html = await file.text();
        expect(html).toContain('<title>a/b:c*?&lt;d&gt;|e</title>');
        expect(html).toContain(`<body>${payload.html}</body>`);
        const fallback = createReaderArticleFile({...payload, title: '///'});
        expect(fallback.name).toBe('article.html');
        expect(createReaderArticleFile({...payload, title: 'x'.repeat(200)}).name).toBe(`${'x'.repeat(120)}.html`);
    });
});

describe('当前页正文提取与安全清洗', () => {
    function page(markup: string, href?: string) {
        const {document} = parseHTML(`<html><head><title>Fallback title</title></head><body>${markup}</body></html>`);
        if (href !== undefined) {
            Object.defineProperty(document, 'location', {value: {href}, configurable: true});
        }
        return document as unknown as Document;
    }

    it('sanitizes scripts, event handlers and script URLs while keeping text, images and links', () => {
        const html = sanitizeReaderArticleHtml(
            '<p>Text <img src="https://example.com/a.png" onerror="evil()" srcset="x 1x"> <script>evil()</script>'
            + '<a href="javascript:evil()">link</a><a href="https://example.com/next" target="_blank">next</a>'
            + '<a href="mailto:reader@example.com">mail</a>'
            + '<iframe src="https://evil.example"></iframe><svg onload="evil()"></svg></p>',
            page(''),
        );
        expect(html).not.toMatch(/script|iframe|svg|onerror|onload|javascript:/u);
        expect(html).toContain('<img src="https://example.com/a.png" srcset="x 1x">');
        expect(html).toContain('<a href="https://example.com/next" target="_blank">next</a>');
        expect(html).toContain('<a href="mailto:reader@example.com">mail</a>');
        expect(html).toContain('Text');
    });

    it('strips <base>, nested <template><script>, <math>, obfuscated/non-allowlisted schemes, and poisoned srcset', () => {
        const doc = page('', 'https://example.com/posts/1');
        const html = sanitizeReaderArticleHtml(
            '<base href="https://evil.example/">'
            + '<div><template><script>evil()</script><p>hidden</p></template></div>'
            + '<math><mtext><img src="x" onerror="evil()"></mtext></math>'
            + '<a href="java\tscript:alert(1)">tab-js</a>'
            + '<a href="java\nscript:alert(2)">nl-js</a>'
            + '<a href="vbscript:msgbox(1)">vbs</a>'
            + '<a href="data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;">data-html</a>'
            + '<a href="data:image/svg+xml,&lt;svg/&gt;">data-svg</a>'
            + '<a href="file:///etc/passwd">local-file</a>'
            + '<a href="blob:https://example.com/1234">blob-url</a>'
            + '<a href="http://[::1">malformed</a>'
            + '<a href="   ">blank</a>'
            + '<img id="mixed" src="https://example.com/ok.png" srcset="https://example.com/1.png 1x, javascript:evil() 2x, data:text/html,evil 3x, https://example.com/2.png">'
            + '<img id="poison" src="file:///etc/passwd" srcset="javascript:evil() 1x, data:text/html,evil 2x, file:///etc/passwd 3x">'
            + '<p>Safe content</p>',
            doc,
        );

        expect(html).not.toMatch(/<base|<template|<script|<math|evil\(|alert\(|msgbox\(|vbscript:|data:|file:|blob:|\[::1/iu);
        expect(html).toContain('<a>tab-js</a>');
        expect(html).toContain('<a>nl-js</a>');
        expect(html).toContain('<a>vbs</a>');
        expect(html).toContain('<a>data-html</a>');
        expect(html).toContain('<a>data-svg</a>');
        expect(html).toContain('<a>local-file</a>');
        expect(html).toContain('<a>blob-url</a>');
        expect(html).toContain('<a>malformed</a>');
        expect(html).toContain('<a>blank</a>');
        expect(html).toContain('<img id="mixed" src="https://example.com/ok.png" srcset="https://example.com/1.png 1x, https://example.com/2.png">');
        expect(html).toContain('<img id="poison">');
        expect(html).toContain('<p>Safe content</p>');
    });

    it('extracts and cleans the article, and returns null without usable content', async () => {
        extractor.mockResolvedValueOnce(null);
        expect(await captureReaderArticle(page('<p>ignored</p>'))).toBeNull();

        const parse = vi.fn(() => ({title: 'Article title', content: '<h1>Heading</h1><p onclick="evil()">Body</p>'}));
        extractor.mockResolvedValueOnce({Defuddle: class {constructor(public page: Document, public options: unknown) {} parse = parse;}, createReadablePageMarkdown: vi.fn()} as never);
        const draft = await captureReaderArticle(page('<nav>ignored</nav>', 'https://example.com/a'));
        expect(draft).toEqual({title: 'Article title', html: '<h1>Heading</h1><p>Body</p>'});

        extractor.mockResolvedValueOnce({Defuddle: class {parse = () => ({title: '', content: '<p></p><img src="https://example.com/a.png">'});}, createReadablePageMarkdown: vi.fn()} as never);
        expect(await captureReaderArticle(page('<p>x</p>'))).toBeNull();

        extractor.mockResolvedValueOnce({Defuddle: class {parse = () => ({title: '', content: null});}, createReadablePageMarkdown: vi.fn()} as never);
        expect(await captureReaderArticle(page('<p>x</p>'))).toBeNull();

        extractor.mockResolvedValueOnce({Defuddle: class {parse = () => ({title: '', content: '<p>Fallback body</p>'});}, createReadablePageMarkdown: vi.fn()} as never);
        expect(await captureReaderArticle(page('<p>x</p>'))).toEqual({title: 'Fallback title', html: '<p>Fallback body</p>'});

        // 页面没有地址也没有标题时标题为空字符串，提取仍按正文完成。
        extractor.mockResolvedValueOnce({Defuddle: class {parse = () => ({title: '', content: '<p>Untitled body</p>'});}, createReadablePageMarkdown: vi.fn()} as never);
        const untitled = page('<p>x</p>');
        expect(await captureReaderArticle(untitled)).toEqual({title: 'Fallback title', html: '<p>Untitled body</p>'});
        const bare = parseHTML('<html><body><p>x</p></body></html>').document as unknown as Document;
        extractor.mockResolvedValueOnce({Defuddle: class {parse = () => ({title: '', content: '<p>Bare body</p>'});}, createReadablePageMarkdown: vi.fn()} as never);
        expect(await captureReaderArticle(bare)).toEqual({title: '', html: '<p>Bare body</p>'});

        extractor.mockRejectedValueOnce(new Error('load failed'));
        await expect(captureReaderArticle(page('<p>x</p>'))).rejects.toThrow('load failed');
    });
});

describe('阅读器模式后台握手', () => {
    function setup(overrides: Partial<Parameters<typeof createReaderArticleHandlers>[0]> = {}) {
        const store = new Map<string, unknown>();
        const ports = {
            extensionId: 'fluentread',
            documentUrl,
            ready: Promise.resolve(),
            isDisabled: vi.fn(() => false),
            read: vi.fn(async (key: string) => store.get(key)),
            write: vi.fn(async (key: string, value: unknown) => {store.set(key, value);}),
            remove: vi.fn(async (key: string) => {store.delete(key);}),
            openWorkspace: vi.fn(async () => undefined),
            now: () => 1_000_000,
            randomId: () => validId,
            ...overrides,
        };
        const [open, take] = createReaderArticleHandlers(ports);
        const context = {sender: pageSender};
        return {ports, store, open, take, context};
    }

    it('stashes a valid payload and opens the workspace with the stash id in the same window', async () => {
        const {ports, store, open, context} = setup();
        await expect(open.handle({type: 'openReaderArticle', ...payload}, context)).resolves.toEqual({status: 'success', success: true});
        expect(store.get(`readerArticle:${validId}`)).toEqual({payload, createdAt: 1_000_000});
        expect(ports.openWorkspace).toHaveBeenCalledWith(`${documentUrl}?${READER_ARTICLE_PARAMETER}=${validId}`, 2);
    });

    it('rejects senders that are not the extension top frame or payloads for another page', async () => {
        const {ports, open, context} = setup();
        const invalid = {status: 'invalid', success: false};
        await expect(open.handle({type: 'openReaderArticle', ...payload}, {sender: undefined})).resolves.toEqual(invalid);
        await expect(open.handle({type: 'openReaderArticle', ...payload}, {sender: {...pageSender, id: 'other'}})).resolves.toEqual(invalid);
        await expect(open.handle({type: 'openReaderArticle', ...payload}, {sender: {...pageSender, frameId: 2}})).resolves.toEqual(invalid);
        await expect(open.handle({type: 'openReaderArticle', ...payload}, {sender: {...pageSender, tab: undefined}})).resolves.toEqual(invalid);
        await expect(open.handle({type: 'openReaderArticle', ...payload, url: undefined}, {sender: {...pageSender, url: undefined, tab: {id: 7}}})).resolves.toEqual(invalid);
        await expect(open.handle({type: 'openReaderArticle', ...payload, url: 'https://other.example.com/post'}, context)).resolves.toEqual(invalid);
        await expect(open.handle({type: 'openReaderArticle', title: 'T', html: '', url: payload.url}, context)).resolves.toEqual(invalid);
        expect(ports.write).not.toHaveBeenCalled();
    });

    it('honours the site switch, storage failures and malformed ids', async () => {
        const disabled = setup({isDisabled: () => true});
        await expect(disabled.open.handle({type: 'openReaderArticle', ...payload}, disabled.context)).resolves.toEqual({status: 'disabled', success: false});
        expect(disabled.ports.openWorkspace).not.toHaveBeenCalled();

        const failing = setup({write: vi.fn(async () => {throw new Error('quota');})});
        await expect(failing.open.handle({type: 'openReaderArticle', ...payload}, failing.context)).resolves.toEqual({status: 'failed', success: false});

        const malformed = setup({randomId: () => 'not-hex'});
        await expect(malformed.open.handle({type: 'openReaderArticle', ...payload}, malformed.context)).resolves.toEqual({status: 'failed', success: false});
        expect(malformed.ports.write).not.toHaveBeenCalled();
    });

    it('lets only the workspace page take a fresh stash once and removes it', async () => {
        const {ports, store, take} = setup();
        store.set(`readerArticle:${validId}`, {payload, createdAt: 999_000});
        await expect(take.handle({type: 'takeReaderArticle', id: validId}, {sender: {...documentSender, id: 'other'}})).resolves.toEqual({status: 'invalid'});
        await expect(take.handle({type: 'takeReaderArticle', id: 'nope'}, {sender: documentSender})).resolves.toEqual({status: 'invalid'});
        expect(ports.remove).not.toHaveBeenCalled();
        await expect(take.handle({type: 'takeReaderArticle', id: validId}, {sender: documentSender})).resolves.toEqual({status: 'success', payload});
        expect(store.has(`readerArticle:${validId}`)).toBe(false);
        await expect(take.handle({type: 'takeReaderArticle', id: validId}, {sender: documentSender})).resolves.toEqual({status: 'missing'});

        const stale = 'b'.repeat(32);
        store.set(`readerArticle:${stale}`, {payload, createdAt: 0});
        await expect(take.handle({type: 'takeReaderArticle', id: stale}, {sender: documentSender})).resolves.toEqual({status: 'missing'});
        expect(store.has(`readerArticle:${stale}`)).toBe(false);

        store.set(`readerArticle:${stale}`, {payload: {title: 'T', html: 'x', url: 'javascript:1'}, createdAt: 999_000});
        await expect(take.handle({type: 'takeReaderArticle', id: stale}, {sender: documentSender})).resolves.toEqual({status: 'missing'});

        const broken = setup({read: vi.fn(async () => {throw new Error('storage down');})});
        await expect(broken.take.handle({type: 'takeReaderArticle', id: validId}, {sender: documentSender})).resolves.toEqual({status: 'missing'});
    });
});

describe('命令面板中的阅读器命令', () => {
    const base: CommandCatalogContext = {translate: (key: string) => key, fullPageActive: true, displayMode: 1,
        floatingBallEnabled: false, smartHighlightEnabled: false, writingAssistantEnabled: false,
        canAreaTranslate: true, canOpenSidepanel: true, canOpenDocument: true, canSmartHighlight: true};
    it('shows the reader command only on pages that can provide an article', () => {
        const hidden = buildDefaultCommandCatalog(base);
        expect(hidden.find(item => item.id === 'open-reader-mode')).toMatchObject({category: 'workspace', available: false});
        const shown = buildDefaultCommandCatalog({...base, canOpenReaderMode: true});
        expect(shown.find(item => item.id === 'open-reader-mode')).toMatchObject({available: true});
        expect(shown.findIndex(item => item.id === 'open-reader-mode')).toBe(shown.findIndex(item => item.id === 'open-document-translation') + 1);
    });
});

describe('阅读器模式在后台消息路由中的完整握手', () => {
    it('stashes through the router, opens the workspace and hands the article back once', async () => {
        const store: Record<string, unknown> = {};
        const create = vi.fn(async (_options: {url: string; windowId?: number}) => undefined);
        vi.stubGlobal('browser', {
            runtime: {id: 'fluentread', getURL: (path: string) => `chrome-extension://fluentread${path}`},
            tabs: {create},
            storage: {local: {
                get: async (key: string) => ({[key]: store[key]}),
                set: async (value: Record<string, unknown>) => {Object.assign(store, value);},
                remove: async (key: string) => {delete store[key];},
            }},
        });
        const router = createBackgroundMessageRouter(createDocumentNavigationHandlers());
        const request = {type: 'openReaderArticle', ...payload};
        // 标签页没有窗口编号时按浏览器默认窗口打开。
        await expect(router.dispatch(request, {sender: {...pageSender, tab: {id: 7}}})).resolves.toEqual({handled: true, response: {status: 'success', success: true}});
        expect(create.mock.calls[0]![0]).not.toHaveProperty('windowId');
        create.mockClear();
        // 上面这次握手留下的暂存不属于后续断言，先清空。
        for (const key of Object.keys(store)) delete store[key];
        config.on = false;
        await expect(router.dispatch(request, {sender: pageSender})).resolves.toEqual({handled: true, response: {status: 'disabled', success: false}});
        config.on = true;
        await expect(router.dispatch(request, {sender: pageSender})).resolves.toEqual({handled: true, response: {status: 'success', success: true}});
        const url = new URL(create.mock.calls[0]![0].url);
        expect(create.mock.calls[0]![0].windowId).toBe(2);
        expect(url.pathname).toBe('/document.html');
        const id = url.searchParams.get(READER_ARTICLE_PARAMETER)!;
        expect(isReaderArticleId(id)).toBe(true);
        const workspace = {id: 'fluentread', url: url.href};
        await expect(router.dispatch({type: 'takeReaderArticle', id}, {sender: workspace}))
            .resolves.toEqual({handled: true, response: {status: 'success', payload}});
        expect(Object.keys(store)).toHaveLength(0);
        await expect(router.dispatch({type: 'takeReaderArticle', id}, {sender: workspace}))
            .resolves.toEqual({handled: true, response: {status: 'missing'}});
    });
});
