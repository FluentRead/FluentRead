import './helpers/vueDomFixture';
/**
 * @file tests/writingSiteExpansion.test.ts
 * 文件职责：验证写作助手十二类一等支持网站扩展、紧凑入口判断、Shadow DOM 深度查询、托管富文本合成粘贴与复制回退、通用网页前置上下文与快捷键呼出/再次按下收起行为。
 * 主要内容：覆盖 Outlook、X、Reddit、LinkedIn、Slack、Discord、Notion、YouTube、Linear、GitLab 的编辑器发现、锚点定位与上下文采集；覆盖 Shadow DOM 编辑器与上下文穿透、托管富文本框架扩展列表与合成粘贴校验、通用网页排除页脚/横幅的前置段落采集、双向快捷键冲突校验及快捷键重复按键收起面板。
 * 模块边界：所有 DOM 与键盘事件均在确定性 Linkedom 环境中运行，不发起在线请求或真实浏览器操作。
 */
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {effectScope, ref} from 'vue';

const shortcutMocks = vi.hoisted(() => ({
    config: {} as any,
    mountWriting: vi.fn(async () => {}),
    unmountWriting: vi.fn(),
    writingMounted: false,
}));

vi.mock('@/src/services/config/store', () => ({
    config: shortcutMocks.config,
}));
vi.mock('element-plus', () => ({
    ElMessage: {warning: vi.fn(), success: vi.fn(), info: vi.fn()},
}));
vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        t: (key: string, params?: Record<string, string>) => params ? `${key}:${JSON.stringify(params)}` : key,
        translateLegacy: (text: string) => text,
    }),
}));

import {Config, normalizeConfig} from '@/src/core/config/model';
import {findClickSelectionHotkeyConflict} from '@/src/core/config/clickSelection';
import {
    applyWritingDraft,
    captureEditor,
    closestDeep,
    collectReplyContext,
    deepActiveElement,
    findReplyActionAnchor,
    findReplyEditors,
    hasComplexRichEditorStructure,
    hasManagedRichEditor,
    hasRichMediaContent,
    isCompactEntrySite,
    isPlainTextWritingSite,
    isWritingEditor,
    querySelectorAllDeep,
    resolveEditableTarget,
    resolveInitialWritingIntent,
    resolveWritingSite,
    restoreEditorSelection,
    writingSite,
} from '@/src/features/writing-assistant/editors';
import {getWritingSiteProfile} from '@/src/features/writing-assistant/siteProfiles';
import {
    clearPendingWritingOpenTarget,
    getLastFocusedWritingEditor,
    isWritingPanelOpen,
    mountWritingShortcut,
    recordFocusedWritingEditor,
    registerWritingOpenHandler,
    registerWritingPanelController,
} from '@/src/features/writing-assistant/shortcutRuntime';
import {useTranslationShortcutSettings} from '@/src/features/settings/ui/useTranslationShortcutSettings';

function page(html: string) {
    const parsed = parseHTML(`<html><body>${html}</body></html>`);
    const doc = parsed.document;
    doc.querySelectorAll<HTMLElement>('*').forEach(element => {
        element.getClientRects = () => [{}] as never;
    });
    return {doc, win: parsed.window};
}

function keyEvent(win: any, overrides: Record<string, unknown> = {}): KeyboardEvent {
    const {isTrusted = true, ...rest} = overrides;
    const event = new win.Event('keydown', {bubbles: true, cancelable: true});
    Object.defineProperty(event, 'isTrusted', {value: isTrusted});
    Object.assign(event, {
        repeat: false,
        altKey: true,
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        key: 'W',
        code: 'KeyW',
        ...rest,
    });
    return event as KeyboardEvent;
}

describe('First-class writing site expansion (12 platforms)', () => {
    it('maps all supported hosts and resolves plainTextOutput, compactEntry, and generic fallback accurately', () => {
        const cases: Array<[string, ReturnType<typeof writingSite>, boolean, boolean]> = [
            ['https://mail.google.com/mail/u/0/', 'gmail', true, false],
            ['https://github.com/o/r/issues/1', 'github', false, false],
            ['https://outlook.live.com/mail/0/inbox', 'outlook', true, false],
            ['https://outlook.office.com/mail/', 'outlook', true, false],
            ['https://outlook.office365.com/mail/', 'outlook', true, false],
            ['https://outlook.cloud.microsoft/mail/', 'outlook', true, false],
            ['https://x.com/user/status/1', 'x', true, true],
            ['https://twitter.com/home', 'x', true, true],
            ['https://reddit.com/r/ts', 'reddit', false, false],
            ['https://www.reddit.com/r/ts/comments/1', 'reddit', false, false],
            ['https://old.reddit.com/r/ts', 'reddit', false, false],
            ['https://sh.reddit.com/r/ts', 'reddit', false, false],
            ['https://linkedin.com/feed/', 'linkedin', true, false],
            ['https://www.linkedin.com/messaging/', 'linkedin', true, false],
            ['https://app.slack.com/client/T1/C1', 'slack', true, true],
            ['https://discord.com/channels/1/2', 'discord', false, true],
            ['https://ptb.discord.com/channels/1/2', 'discord', false, true],
            ['https://canary.discord.com/channels/1/2', 'discord', false, true],
            ['https://notion.so/page-1', 'notion', false, false],
            ['https://www.notion.so/page-1', 'notion', false, false],
            ['https://www.youtube.com/watch?v=1', 'youtube', true, false],
            ['https://m.youtube.com/watch?v=1', 'youtube', true, false],
            ['https://linear.app/team/issue/ENG-1', 'linear', false, false],
            ['https://gitlab.com/group/project/-/issues/1', 'gitlab', false, false],
            ['https://chatgpt.com/c/1', 'chatgpt', false, true],
            ['https://chat.openai.com/', 'chatgpt', false, true],
            ['https://claude.ai/chat/1', 'claude', false, true],
            ['https://web.whatsapp.com/', 'whatsapp', true, true],
            ['https://web.telegram.org/k/', 'telegram', true, true],
            ['https://acme.atlassian.net/browse/PROJ-1', 'atlassian', false, false],
            ['https://acme.feishu.cn/docx/1', 'feishu', true, true],
            ['https://acme.larksuite.com/messenger/', 'feishu', true, true],
        ];
        for (const [url, expected, plain, compact] of cases) {
            expect(writingSite(url), url).toBe(expected);
            expect(resolveWritingSite(url), url).toBe(expected);
            expect(getWritingSiteProfile(expected)?.site).toBe(expected);
            expect(isPlainTextWritingSite(expected), url).toBe(plain);
            expect(isCompactEntrySite(expected), url).toBe(compact);
        }
        expect(writingSite('https://example.com/post')).toBeNull();
        expect(writingSite('ftp://x.com/foo')).toBeNull();
        expect(writingSite('ws://github.com/a/b')).toBeNull();
        expect(writingSite('http://outlook.office.com/mail/')).toBeNull();
        expect(resolveWritingSite('https://example.com/post')).toBe('generic');
        expect(resolveWritingSite('https://github.com/settings/profile')).toBe('generic');
        expect(resolveWritingSite('https://mail.google.com/settings')).toBe('generic');
        expect(resolveWritingSite('ftp://x.com/foo')).toBeNull();
        expect(resolveWritingSite('chrome://settings')).toBeNull();
        expect(getWritingSiteProfile('generic')).toBeNull();
        expect(getWritingSiteProfile(null)).toBeNull();
        expect(isPlainTextWritingSite('generic')).toBe(true);
        expect(isPlainTextWritingSite(undefined)).toBe(true);
        expect(isCompactEntrySite('generic')).toBe(false);
        expect(isCompactEntrySite(undefined)).toBe(false);
    });

    it('supports Outlook compose/reply editor, locale-agnostic Ctrl+Enter button, subject, and thread body', () => {
        const {doc} = page(`<main role="main">
            <div data-testid="SubjectLine">Q4 Launch Plan</div>
            <div aria-label="Message body">Can we confirm the release window?</div>
            <div data-app-section="MailCompose">
                <input aria-label="Add a subject" value="Re: Q4 Launch Plan">
                <div role="textbox" contenteditable="true">Draft reply</div>
                <button data-testid="ComposeSendButton" aria-label="Send">Send</button>
            </div>
        </main>`);
        const editors = findReplyEditors(doc, 'outlook');
        expect(editors).toHaveLength(1);
        expect(findReplyActionAnchor(editors[0], 'outlook')?.textContent).toBe('Send');
        const context = collectReplyContext(doc, 'outlook', editors[0]);
        expect(context).toContain('邮件主题：Q4 Launch Plan');
        expect(context).toContain('当前邮件：Can we confirm the release window?');
        expect(resolveInitialWritingIntent('outlook', 'https://outlook.cloud.microsoft/mail/', '', context)).toBe('reply');
        expect(resolveInitialWritingIntent('outlook', 'https://outlook.cloud.microsoft/mail/', '', '邮件主题：New mail')).toBe('draft');
        // Locale-agnostic Ctrl+Enter send button inside ComposeContainer
        const jaDoc = page('<div data-testid="ComposeContainer"><div role="textbox" contenteditable="true"></div><button title="送信 (Ctrl+Enter)">送信</button></div>').doc;
        expect(findReplyActionAnchor(findReplyEditors(jaDoc, 'outlook')[0], 'outlook')?.textContent).toBe('送信');
        // Standalone new-compose dialog reads the editable Subject input directly.
        const compose = page('<div role="dialog"><input aria-label="Add a subject" value="New Proposal"><div role="textbox" contenteditable="true"></div><button aria-label="Send">Send</button></div>').doc;
        expect(collectReplyContext(compose, 'outlook', findReplyEditors(compose, 'outlook')[0])).toBe('邮件主题：New Proposal');
    });

    it('supports X / Twitter compose box, parent tweet context with author, and tweetButton anchor', () => {
        const {doc} = page(`<main><div data-testid="primaryColumn">
            <article><div data-testid="User-Name">Alice</div><div data-testid="tweetText">Shipping v2 today!</div></article>
            <div data-testid="inline_reply_offscreen">
                <div data-testid="tweetTextarea_0" role="textbox" contenteditable="true"></div>
                <button data-testid="tweetButtonInline">Reply</button>
            </div>
        </div></main>`);
        const editors = findReplyEditors(doc, 'x');
        expect(editors).toHaveLength(1);
        expect(findReplyActionAnchor(editors[0], 'x')?.textContent).toBe('Reply');
        const context = collectReplyContext(doc, 'x', editors[0]);
        expect(context).toContain('当前推文：回复作者：Alice\nShipping v2 today!');
        expect(resolveInitialWritingIntent('x', 'https://x.com/alice/status/1', '', context)).toBe('reply');
        expect(resolveInitialWritingIntent('x', 'https://x.com/home', '', '')).toBe('draft');
    });

    it('supports Reddit shreddit-composer in Light DOM and Shadow DOM plus old reddit textareas', () => {
        const {doc} = page(`<main>
            <shreddit-post><h1 slot="title">Best TypeScript tips</h1></shreddit-post>
            <shreddit-comment>
                <a slot="authorName">dev_user</a>
                <div slot="comment">Use strict mode everywhere.</div>
                <shreddit-composer id="shadow-host"></shreddit-composer>
            </shreddit-comment>
            <form class="usertext-edit"><textarea name="text"></textarea><button class="save">save</button></form>
        </main>`);
        // Attach a mock shadowRoot on shreddit-composer containing the editor and submit button!
        const shadowHost = doc.querySelector<HTMLElement>('#shadow-host')!;
        const shadowTree = parseHTML('<html><body><div id="shadow-editor" contenteditable="true" role="textbox"></div><button slot="submit-button">Comment</button></body></html>').document.body;
        shadowTree.querySelectorAll<HTMLElement>('*').forEach(el => {
            el.getClientRects = () => [{}] as never;
            el.getRootNode = () => shadowRoot as unknown as Node;
            Object.defineProperty(el, 'ownerDocument', {value: doc, configurable: true});
            Object.defineProperty(el, 'isConnected', {value: true, configurable: true});
        });
        const shadowRoot = {
            host: shadowHost,
            querySelectorAll: (sel: string) => shadowTree.querySelectorAll(sel),
            querySelector: (sel: string) => shadowTree.querySelector(sel),
        };
        Object.defineProperty(shadowHost, 'shadowRoot', {value: shadowRoot, configurable: true});

        const editors = findReplyEditors(doc, 'reddit');
        expect(editors).toHaveLength(2);
        const shadowEditor = editors.find(el => el.id === 'shadow-editor')!;
        const oldEditor = editors.find(el => el.tagName === 'TEXTAREA')!;
        expect(shadowEditor).toBeDefined();
        expect(oldEditor).toBeDefined();
        expect(findReplyActionAnchor(shadowEditor, 'reddit')?.textContent).toBe('Comment');
        expect(findReplyActionAnchor(oldEditor, 'reddit')?.textContent).toBe('save');
        expect(closestDeep(shadowEditor, 'shreddit-composer')).toBe(shadowHost);
        const context = collectReplyContext(doc, 'reddit', shadowEditor);
        expect(context).toContain('帖子标题：Best TypeScript tips');
        expect(context).toContain('回复作者：dev_user');
        expect(context).toContain('Use strict mode everywhere.');

        // querySelectorAllDeep skips excludedUi shadow hosts, handles maxDepth=0, and closestDeep bounds >6-level shadow nesting
        expect(querySelectorAllDeep(shadowHost, 'div[contenteditable="true"]', 0)).toEqual([]);
        expect(querySelectorAllDeep(shadowHost, 'div[contenteditable="true"]', 1)).toHaveLength(1);
        const uiShadowHost = doc.createElement('div');
        uiShadowHost.setAttribute('data-fluent-read-ui', 'own');
        Object.defineProperty(uiShadowHost, 'shadowRoot', {value: shadowRoot, configurable: true});
        doc.body.append(uiShadowHost);
        expect(querySelectorAllDeep(doc, '#shadow-editor').length).toBe(1);

        let deepChild: HTMLElement = doc.createElement('div');
        for (let i = 0; i < 8; i++) {
            const parentHost = doc.createElement('div');
            const sr = {host: parentHost};
            deepChild.getRootNode = (() => sr) as never;
            deepChild = parentHost;
        }
        const leaf = doc.createElement('span');
        let cursor: any = leaf;
        for (let i = 0; i < 8; i++) {
            const host = doc.createElement('div');
            cursor.getRootNode = (() => ({host})) as never;
            cursor = host;
        }
        expect(closestDeep(leaf, '.non-existent-selector')).toBeNull();
        // shadowRoot with null host and direct-shadow-child snippet (parentElement === null)
        const orphan = doc.createElement('div');
        orphan.getRootNode = (() => ({host: null})) as never;
        expect(closestDeep(orphan, 'main')).toBeNull();
        const directSnippet = doc.createElement('p');
        directSnippet.textContent = 'Direct shadow snippet';
        directSnippet.getClientRects = () => [{}] as never;
        Object.defineProperty(directSnippet, 'parentElement', {value: null, configurable: true});
        directSnippet.getRootNode = (() => ({host: doc.body})) as never;
        const fakeRoot = {
            querySelectorAll: (sel: string) => (sel === '*' ? [] : [directSnippet]),
        };
        const directHost = doc.createElement('div');
        Object.defineProperty(directHost, 'shadowRoot', {value: fakeRoot, configurable: true});
        doc.body.append(directHost);
        expect(collectReplyContext(doc, 'generic')).toContain('Direct shadow snippet');
        directHost.remove();
    });

    it('supports LinkedIn Quill and role=textbox editors with post/message context', () => {
        const {doc} = page(`<main><div class="msg-convo-wrapper">
            <h2 class="msg-overlay-bubble-header__title">Partnership chat</h2>
            <div class="msg-s-message-group">
                <span class="msg-s-message-group__name">Bob</span>
                <p class="msg-s-event-listitem__body">Would love to connect next Tuesday.</p>
            </div>
            <form class="msg-form">
                <div class="ql-editor" contenteditable="true"></div>
                <button class="msg-form__send-button" type="submit">Send</button>
            </form>
        </div></main>`);
        const editors = findReplyEditors(doc, 'linkedin');
        expect(editors).toHaveLength(1);
        expect(hasManagedRichEditor(editors[0])).toBe(true);
        expect(findReplyActionAnchor(editors[0], 'linkedin')?.textContent).toBe('Send');
        const context = collectReplyContext(doc, 'linkedin', editors[0]);
        expect(context).toContain('会话主题：Partnership chat');
        expect(context).toContain('回复作者：Bob\nWould love to connect next Tuesday.');
    });

    it('supports Slack message composer, send button, and visible channel/thread context', () => {
        const {doc} = page(`<main><div class="p-workspace__secondary_view">
            <div data-qa="channel_name">#frontend-team</div>
            <div data-qa="virtual-list-item">
                <button data-qa="message_sender_name">Carol</button>
                <div data-qa="message-text">Please review PR #42 before standup.</div>
            </div>
            <div data-qa="message_composer">
                <div data-qa="message_input"><div class="ql-editor" contenteditable="true"></div></div>
                <button data-qa="texty_send_button">Send</button>
            </div>
        </div></main>`);
        const editors = findReplyEditors(doc, 'slack');
        expect(editors).toHaveLength(1);
        expect(findReplyActionAnchor(editors[0], 'slack')?.textContent).toBe('Send');
        const context = collectReplyContext(doc, 'slack', editors[0]);
        expect(context).toContain('频道主题：#frontend-team');
        expect(context).toContain('Please review PR #42 before standup.');
    });

    it('resolves independent anchors for both primary and secondary composers on Slack and multi-pane collaboration pages', () => {
        // Slack real split-pane DOM: editor inside .c-texty_input_unstyled__container, send button in sibling footer inside .c-wysiwyg_container,
        // and also fallback when editor & footer sit directly under .p-workspace__primary_view without <main>.
        const slackSplit = page(`<div class="p-client_workspace">
            <div class="p-workspace__primary_view">
                <div data-qa="channel_name">#general</div>
                <div data-qa="message-text">Main channel message.</div>
                <div class="p-message_pane_input">
                    <div class="c-wysiwyg_container">
                        <div class="c-texty_input_unstyled__container" data-qa="message_input">
                            <div class="ql-editor" contenteditable="true" role="textbox"></div>
                        </div>
                        <div class="c-wysiwyg_container__footer">
                            <button data-qa="texty_send_button">Send main</button>
                        </div>
                    </div>
                </div>
            </div>
            <div class="p-workspace__secondary_view">
                <div data-qa="message-text">Thread reply context.</div>
                <div class="p-threads_flexpane__input">
                    <div class="c-texty_input_unstyled__container" data-qa="message_input">
                        <div class="ql-editor" contenteditable="true" role="textbox"></div>
                    </div>
                    <div class="c-wysiwyg_container__footer">
                        <button data-qa="texty_send_button">Send thread</button>
                    </div>
                </div>
            </div>
        </div>`).doc;
        const slackEditors = findReplyEditors(slackSplit, 'slack');
        expect(slackEditors).toHaveLength(2);
        expect(findReplyActionAnchor(slackEditors[0], 'slack')?.textContent).toBe('Send main');
        expect(findReplyActionAnchor(slackEditors[1], 'slack')?.textContent).toBe('Send thread');
        expect(collectReplyContext(slackSplit, 'slack', slackEditors[0])).toContain('Main channel message.');
        expect(collectReplyContext(slackSplit, 'slack', slackEditors[0])).not.toContain('Thread reply context.');

        // Slack primary view without .c-wysiwyg_container or <main> (even with sidebar open)
        const slackPrimaryDirect = page(`<div class="p-workspace-layout">
            <div class="p-workspace__primary_view">
                <div class="c-texty_input_unstyled__container" data-qa="message_input">
                    <div class="ql-editor" contenteditable="true" role="textbox"></div>
                </div>
                <div class="toolbar"><button data-qa="texty_send_button">Send primary</button></div>
            </div>
            <div class="p-workspace__secondary_view">
                <div class="c-texty_input_unstyled__container" data-qa="message_input">
                    <div class="ql-editor" contenteditable="true" role="textbox"></div>
                </div>
                <div class="toolbar"><button data-qa="texty_send_button">Send sidebar</button></div>
            </div>
        </div>`).doc;
        const slackDirectEditors = findReplyEditors(slackPrimaryDirect, 'slack');
        expect(slackDirectEditors).toHaveLength(2);
        expect(findReplyActionAnchor(slackDirectEditors[0], 'slack')?.textContent).toBe('Send primary');
        expect(findReplyActionAnchor(slackDirectEditors[1], 'slack')?.textContent).toBe('Send sidebar');

        // Discord / Telegram / Feishu split-pane main + sidebar composers
        const feishuSplit = page(`<main>
            <div class="chat-window-main">
                <div class="chat-input-wrapper">
                    <div class="lark-editor"><div data-slate-editor="true" contenteditable="true"></div></div>
                    <button data-testid="send-button">发送主消息</button>
                </div>
            </div>
            <div class="thread-panel">
                <div class="chat-input-wrapper">
                    <div class="lark-editor"><div data-slate-editor="true" contenteditable="true"></div></div>
                    <button data-testid="send-button">发送话题回复</button>
                </div>
            </div>
        </main>`).doc;
        const feishuEditors = findReplyEditors(feishuSplit, 'feishu');
        expect(feishuEditors).toHaveLength(2);
        expect(findReplyActionAnchor(feishuEditors[0], 'feishu')?.textContent).toBe('发送主消息');
        expect(findReplyActionAnchor(feishuEditors[1], 'feishu')?.textContent).toBe('发送话题回复');
    });

    it('supports Discord Slate composer without anchoring inside Nitro/GIF/Emoji icon bar buttons', () => {
        const {doc} = page(`<main>
            <h1>#general</h1>
            <li id="chat-messages-1"><span class="username_abc">Dan</span><div id="message-content-1">Anyone free to pair?</div></li>
            <form>
                <div class="channelTextArea_abc">
                    <div role="textbox" data-slate-editor="true" contenteditable="true">Initial</div>
                    <div class="buttons_xyz">
                        <button aria-label="Send a gift">Nitro</button>
                        <button aria-label="Open GIF picker">GIF</button>
                    </div>
                </div>
            </form>
        </main>`);
        const editors = findReplyEditors(doc, 'discord');
        expect(editors).toHaveLength(1);
        const anchor = findReplyActionAnchor(editors[0], 'discord')!;
        // Must anchor to the .buttons_ container itself, NEVER to the Nitro/GIF <button> inside it!
        expect(anchor.tagName).toBe('DIV');
        expect(anchor.className).toBe('buttons_xyz');
        const context = collectReplyContext(doc, 'discord', editors[0]);
        expect(context).toContain('频道主题：#general');
        expect(context).toContain('回复作者：Dan\nAnyone free to pair?');
        expect(hasManagedRichEditor(editors[0])).toBe(true);
        expect(hasComplexRichEditorStructure(editors[0])).toBe(true);
        const snap = captureEditor(editors[0], 'https://discord.com/channels/1/2');
        expect(applyWritingDraft(snap, 'Sure!', snap.url)).toContain('页面框架托管');
    });

    it('supports Notion, YouTube, Linear, and GitLab first-class profiles', () => {
        const notion = page(`<main>
            <div class="notion-page-block"><h1>Architecture RFC</h1></div>
            <div class="notion-page-discussion">
                <div data-content-editable-leaf="true">Should we split the storage layer?</div>
                <div contenteditable="true" role="textbox"></div>
                <div role="button" aria-label="Send comment">Send</div>
            </div>
        </main>`).doc;
        const [notionEditor] = findReplyEditors(notion, 'notion');
        expect(findReplyActionAnchor(notionEditor, 'notion')?.textContent).toBe('Send');
        expect(collectReplyContext(notion, 'notion', notionEditor)).toContain('Should we split the storage layer?');
        expect(resolveInitialWritingIntent('notion', 'https://www.notion.so/rfc', '', 'ctx')).toBe('draft');

        const yt = page(`<main><ytd-watch-flexy>
            <ytd-watch-metadata><h1>TypeScript Deep Dive</h1></ytd-watch-metadata>
            <ytd-comment-thread-renderer>
                <ytd-comment-view-model><a id="author-text">@viewer</a><div id="content-text">Great explanation!</div></ytd-comment-view-model>
                <ytd-commentbox>
                    <div id="contenteditable-root" contenteditable="true" aria-label="Add a reply"></div>
                    <ytd-button-renderer id="submit-button"><button>Reply</button></ytd-button-renderer>
                </ytd-commentbox>
            </ytd-comment-thread-renderer>
        </ytd-watch-flexy></main>`).doc;
        const [ytEditor] = findReplyEditors(yt, 'youtube');
        expect(ytEditor.id).toBe('contenteditable-root');
        expect(findReplyActionAnchor(ytEditor, 'youtube')?.textContent).toBe('Reply');
        const ytCtx = collectReplyContext(yt, 'youtube', ytEditor);
        expect(ytCtx).toContain('回复作者：@viewer');
        expect(ytCtx).toContain('Great explanation!');

        const linear = page(`<main>
            <h1 data-testid="issue-title">Improve editor paste handling</h1>
            <div data-testid="issue-description">Users cannot paste into ProseMirror cleanly.</div>
            <div data-testid="comment-item"><span data-testid="comment-author">Eve</span><div data-testid="comment-body">Looking into ClipboardEvent.</div></div>
            <div data-testid="comment-input">
                <div class="ProseMirror" contenteditable="true"></div>
                <button aria-label="Comment">Comment</button>
            </div>
        </main>`).doc;
        const [linearEditor] = findReplyEditors(linear, 'linear');
        expect(hasManagedRichEditor(linearEditor)).toBe(true);
        expect(findReplyActionAnchor(linearEditor, 'linear')?.textContent).toBe('Comment');
        const linearCtx = collectReplyContext(linear, 'linear', linearEditor);
        expect(linearCtx).toContain('议题标题：Improve editor paste handling');
        expect(linearCtx).toContain('Looking into ClipboardEvent.');

        const gitlab = page(`<main>
            <h1 data-testid="issue-title">Fix MR review form</h1>
            <div class="detail-page-description"><div class="md">Details about the regression.</div></div>
            <li class="note"><span class="note-header-author-name">Frank</span><div class="note-text md">Can reproduce on 17.0.</div></li>
            <form class="common-note-form">
                <textarea name="note[note]"></textarea>
                <button data-testid="comment-button" type="submit">Comment</button>
            </form>
            <form class="note-form">
                <div class="ProseMirror" contenteditable="true"></div>
                <button type="submit">Save rich note</button>
            </form>
        </main>`).doc;
        const gitlabEditors = findReplyEditors(gitlab, 'gitlab');
        expect(gitlabEditors).toHaveLength(2);
        const [gitlabEditor, gitlabRichEditor] = gitlabEditors;
        expect(findReplyActionAnchor(gitlabEditor, 'gitlab')?.textContent).toBe('Comment');
        expect(findReplyActionAnchor(gitlabRichEditor, 'gitlab')?.textContent).toBe('Save rich note');
        const gitlabCtx = collectReplyContext(gitlab, 'gitlab', gitlabEditor);
        expect(gitlabCtx).toContain('议题标题：Fix MR review form');
        expect(gitlabCtx).toContain('回复作者：Frank\nCan reproduce on 17.0.');

        // Round-2 platforms: ChatGPT, Claude, WhatsApp, Telegram, Atlassian (Jira/Confluence), Feishu/Lark
        const chatgpt = page(`<main><div data-message-author-role="assistant"><div class="markdown">Here is the summary.</div></div><form><div id="prompt-textarea" class="ProseMirror" contenteditable="true"></div><button data-testid="send-button">Send</button></form></main>`).doc;
        const [gptEditor] = findReplyEditors(chatgpt, 'chatgpt');
        expect(findReplyActionAnchor(gptEditor, 'chatgpt')?.textContent).toBe('Send');
        expect(collectReplyContext(chatgpt, 'chatgpt', gptEditor)).toContain('Here is the summary.');

        const claude = page(`<main><header><h1>Design Review</h1></header><div class="font-claude-response">Consider decoupling state.</div><fieldset><div class="ProseMirror" contenteditable="true"></div><button aria-label="Send message">Send</button></fieldset></main>`).doc;
        const [claudeEditor] = findReplyEditors(claude, 'claude');
        expect(findReplyActionAnchor(claudeEditor, 'claude')?.textContent).toBe('Send');
        expect(collectReplyContext(claude, 'claude', claudeEditor)).toContain('Consider decoupling state.');

        const wa = page(`<div id="main"><header><span title="Team Chat">Team Chat</span></header><div class="message-in"><span class="copyable-text">On my way!</span></div><footer><div data-lexical-editor="true" contenteditable="true" role="textbox"></div><button><span data-icon="send">Send</span></button></footer></div>`).doc;
        const [waEditor] = findReplyEditors(wa, 'whatsapp');
        const waAnchor = findReplyActionAnchor(waEditor, 'whatsapp');
        expect(waAnchor?.tagName).toBe('BUTTON');
        expect(waAnchor?.textContent).toBe('Send');
        expect(collectReplyContext(wa, 'whatsapp', waEditor)).toContain('On my way!');

        const tg = page(`<div id="column-center"><div class="chat-info"><span class="peer-title">Dev Group</span></div><div class="Message"><div class="text-content">Release is live</div></div><div class="chat-input"><div id="editable-message-text" contenteditable="true"></div><button class="send">Send</button></div></div>`).doc;
        const [tgEditor] = findReplyEditors(tg, 'telegram');
        expect(hasManagedRichEditor(tgEditor)).toBe(true);
        expect(findReplyActionAnchor(tgEditor, 'telegram')?.textContent).toBe('Send');
        expect(collectReplyContext(tg, 'telegram', tgEditor)).toContain('Release is live');

        const jira = page(`<main><h1 data-testid="issue.views.issue-base.foundation.summary.heading">PROJ-42 Login bug</h1><div data-testid="comment-body">Reproduced on Safari.</div><div data-testid="comment-editor"><div class="ProseMirror" contenteditable="true"></div><button data-testid="comment-save-button">Save</button></div></main>`).doc;
        const [jiraEditor] = findReplyEditors(jira, 'atlassian');
        expect(findReplyActionAnchor(jiraEditor, 'atlassian')?.textContent).toBe('Save');
        expect(collectReplyContext(jira, 'atlassian', jiraEditor)).toContain('PROJ-42 Login bug');

        const feishu = page(`<main><div class="chat-header-title">项目沟通群</div><div class="message-item"><span class="message-sender-name">Grace</span><div class="text-message">请确认发布时间</div></div><div contenteditable="true">Unrelated editable widget</div><div class="lark-editor"><div class="zone-container" contenteditable="true" role="textbox"></div><button type="button"><span class="send-btn">发送</span></button></div></main>`).doc;
        const feishuEditors = findReplyEditors(feishu, 'feishu');
        expect(feishuEditors).toHaveLength(1);
        const [feishuEditor] = feishuEditors;
        expect(hasManagedRichEditor(feishuEditor)).toBe(true);
        const feishuAnchor = findReplyActionAnchor(feishuEditor, 'feishu');
        expect(feishuAnchor?.tagName).toBe('BUTTON');
        expect(feishuAnchor?.textContent).toBe('发送');
        expect(collectReplyContext(feishu, 'feishu', feishuEditor)).toContain('请确认发布时间');
    });
});

describe('Universal generic editor mode, managed rich editors & synthetic paste', () => {
    it('accepts standard text controls and contenteditable in generic mode while excluding password/hidden/UI nodes', () => {
        const {doc} = page(`
            <textarea id="ta"></textarea>
            <input id="text" type="text">
            <input id="plain">
            <input id="pw" type="password">
            <div id="ce" contenteditable="true">
                <p id="child">Inner text</p>
                <span contenteditable="false"><em id="island">Read-only chip</em></span>
                <input id="nested-pw" type="password">
                <textarea id="nested-disabled" disabled></textarea>
                <select id="nested-select"><option>A</option></select>
                <button id="nested-btn" type="button">Act</button>
                <span id="nested-role-btn" role="button">Role act</span>
            </div>
            <div id="bare-ce" contenteditable=""></div>
            <div id="aria-disabled-ce" contenteditable="true" aria-disabled="true"></div>
            <div id="aria-readonly-ce" contenteditable="true" aria-readonly="true"></div>
            <div id="pt" contenteditable="plaintext-only"></div>
            <div id="div">Not editable</div>
            <div data-fluent-read-ui="writing"><textarea id="own"></textarea></div>
        `);
        expect(isWritingEditor(doc.querySelector('#ta'), 'generic')).toBe(true);
        expect(isWritingEditor(doc.querySelector('#text'), 'generic')).toBe(true);
        expect(isWritingEditor(doc.querySelector('#plain'), 'generic')).toBe(true);
        expect(isWritingEditor(doc.querySelector('#pw'), 'generic')).toBe(false);
        expect(isWritingEditor(doc.querySelector('#ce'), 'generic')).toBe(true);
        expect(isWritingEditor(doc.querySelector('#bare-ce'), 'generic')).toBe(true);
        expect(isWritingEditor(doc.querySelector('#aria-disabled-ce'), 'generic')).toBe(false);
        expect(isWritingEditor(doc.querySelector('#aria-readonly-ce'), 'generic')).toBe(false);
        expect(isWritingEditor(doc.querySelector('#pt'), 'generic')).toBe(true);
        expect(isWritingEditor(doc.querySelector('#div'), 'generic')).toBe(false);
        expect(isWritingEditor(doc.querySelector('#own'), 'generic')).toBe(false);

        expect(resolveEditableTarget(null, 'generic')).toBeNull();
        expect(resolveEditableTarget(doc.querySelector('#child'), 'generic')).toBe(doc.querySelector('#ce'));
        expect(resolveEditableTarget(doc.querySelector('#island'), 'generic')).toBeNull();
        expect(resolveEditableTarget(doc.querySelector('#nested-pw'), 'generic')).toBeNull();
        expect(resolveEditableTarget(doc.querySelector('#nested-disabled'), 'generic')).toBeNull();
        expect(resolveEditableTarget(doc.querySelector('#nested-select'), 'generic')).toBeNull();
        expect(resolveEditableTarget(doc.querySelector('#nested-btn'), 'generic')).toBeNull();
        expect(resolveEditableTarget(doc.querySelector('#nested-role-btn'), 'generic')).toBeNull();
        expect(resolveEditableTarget(doc.querySelector('#child'), 'github')).toBeNull();
        expect(resolveEditableTarget(doc.querySelector('#div'), 'generic')).toBeNull();
        expect(findReplyEditors(doc, 'generic')).toEqual([]);
        expect(findReplyActionAnchor(doc.querySelector<HTMLElement>('#ta')!, 'generic')).toBeNull();
    });

    it('pierces open Shadow DOM for deepActiveElement, guards cycles/depth, and ignores FluentRead UI descendants', () => {
        const {doc} = page('<div id="host"></div><div id="own" data-fluent-read-ui="writing"><div id="own-child"></div></div>');
        const host = doc.querySelector<HTMLElement>('#host')!;
        const inner = doc.createElement('textarea');
        Object.defineProperty(host, 'shadowRoot', {value: {activeElement: inner}});
        Object.defineProperty(doc, 'activeElement', {configurable: true, value: host});
        expect(deepActiveElement(doc)).toBe(inner);

        const ownChild = doc.querySelector<HTMLElement>('#own-child')!;
        Object.defineProperty(doc, 'activeElement', {configurable: true, value: ownChild});
        expect(deepActiveElement(doc)).toBeNull();

        const cycleA = doc.createElement('div');
        const cycleB = doc.createElement('div');
        Object.defineProperty(cycleA, 'shadowRoot', {value: {activeElement: cycleB}});
        Object.defineProperty(cycleB, 'shadowRoot', {value: {activeElement: cycleA}});
        Object.defineProperty(doc, 'activeElement', {configurable: true, value: cycleA});
        expect(deepActiveElement(doc)).toBe(cycleB);

        let root = doc.createElement('div');
        let current = root;
        for (let i = 0; i < 18; i++) {
            const next = doc.createElement('div');
            Object.defineProperty(current, 'shadowRoot', {value: {activeElement: next}});
            current = next;
        }
        Object.defineProperty(doc, 'activeElement', {configurable: true, value: root});
        expect(deepActiveElement(doc)).toBeNull();

        Object.defineProperty(doc, 'activeElement', {configurable: true, value: null});
        expect(deepActiveElement(doc)).toBeNull();
    });

    it('collects nearest preceding headings/paragraphs relative to the editor and ignores trailing footers and cookie banners', () => {
        const {doc} = page(`<article>
            <h1>Feedback Form</h1>
            <p>Tell us how we can improve the product.<span class="fluent-read-bilingual-content">Translated</span></p>
            <label for="f1">Your message</label><textarea id="f1"></textarea>
            <label>Inline label<input id="f2" type="text"></label>
            <textarea id="f3" placeholder="Write a note"></textarea>
            <textarea id="f4" aria-label="Direct aria"></textarea>
            <label hidden for="f5">Hidden label</label><textarea id="f5"></textarea>
            <label for="f6">   </label><textarea id="f6" placeholder="Fallback placeholder"></textarea>
            <p>Trailing disclaimer after all editors</p>
            <footer><p>Cookie consent banner and copyright 2026</p></footer>
        </article>`);
        doc.title = 'Support Portal';
        const c1 = collectReplyContext(doc, 'generic', doc.querySelector<HTMLElement>('#f1')!);
        expect(c1).toContain('页面标题：Support Portal');
        expect(c1).toContain('输入提示：Your message');
        expect(c1).toContain('Tell us how we can improve the product.');
        expect(c1).not.toContain('Translated');
        expect(c1).not.toContain('Cookie consent banner');
        expect(c1).not.toContain('Trailing disclaimer');

        expect(collectReplyContext(doc, 'generic', doc.querySelector<HTMLElement>('#f2')!)).toContain('输入提示：Inline label');
        expect(collectReplyContext(doc, 'generic', doc.querySelector<HTMLElement>('#f3')!)).toContain('输入提示：Write a note');
        expect(collectReplyContext(doc, 'generic', doc.querySelector<HTMLElement>('#f4')!)).toContain('输入提示：Direct aria');
        expect(collectReplyContext(doc, 'generic', doc.querySelector<HTMLElement>('#f5')!)).not.toContain('Hidden label');
        expect(collectReplyContext(doc, 'generic', doc.querySelector<HTMLElement>('#f6')!)).toContain('输入提示：Fallback placeholder');
        expect(collectReplyContext(doc, 'generic')).toContain('页面标题：Support Portal');
        expect(collectReplyContext(doc, 'generic')).not.toContain('Cookie consent banner');

        // Editor at top of article (no preceding paragraphs) falls back to leading content
        const topDoc = page('<article><textarea id="top-ed"></textarea><h2>Section heading</h2><p>Leading instructions</p><footer><p>Footer noise</p></footer></article>').doc;
        const topCtx = collectReplyContext(topDoc, 'generic', topDoc.querySelector<HTMLElement>('#top-ed')!);
        expect(topCtx).toContain('Leading instructions');
        expect(topCtx).not.toContain('Footer noise');

        // Shadow-root explicit label[for] and CSS.escape fallback
        const shadowLabelTree = parseHTML('<html><body><label for="s-ed">Shadow label</label><textarea id="s-ed"></textarea></body></html>').document.body;
        const shadowEd = shadowLabelTree.querySelector<HTMLElement>('#s-ed')!;
        const shadowLabel = shadowLabelTree.querySelector<HTMLElement>('label')!;
        shadowEd.getClientRects = () => [{}] as never;
        shadowLabel.getClientRects = () => [{}] as never;
        Object.defineProperty(shadowEd, 'ownerDocument', {value: doc, configurable: true});
        Object.defineProperty(shadowEd, 'isConnected', {value: true, configurable: true});
        Object.defineProperty(shadowLabel, 'ownerDocument', {value: doc, configurable: true});
        const labelRoot = {host: doc.body, querySelector: (sel: string) => shadowLabelTree.querySelector(sel)};
        shadowEd.getRootNode = (() => labelRoot) as never;
        shadowLabel.getRootNode = (() => labelRoot) as never;
        const prevCss = (globalThis as any).CSS;
        (globalThis as any).CSS = {escape: (v: string) => v};
        expect(collectReplyContext(doc, 'generic', shadowEd)).toContain('输入提示：Shadow label');
        (globalThis as any).CSS = prevCss;

        const detached = doc.createElement('textarea');
        expect(collectReplyContext(doc, 'generic', detached)).toBe('');
        const empty = page('').doc;
        empty.title = '';
        expect(collectReplyContext(empty, 'generic')).toBe('');
        const noBody = page('').doc;
        noBody.title = '';
        Object.defineProperty(noBody, 'body', {value: null});
        expect(collectReplyContext(noBody, 'generic')).toBe('');
        const emptyBody = page('<p>   </p>').doc;
        emptyBody.title = '';
        expect(collectReplyContext(emptyBody, 'generic')).toBe('');
    });

    it('detects all managed rich editor frameworks, applies via synthetic paste when accepted, and falls back to copy when rejected', () => {
        const {doc, win} = page(`
            <div class="ProseMirror" contenteditable="true">PM content</div>
            <div data-lexical-editor="true" contenteditable="true">Lexical content</div>
            <div data-slate-editor="true" contenteditable="true">Slate content</div>
            <div class="public-DraftEditor-content" contenteditable="true">Draft content</div>
            <div class="ql-editor" contenteditable="true">Quill content</div>
            <div data-content-editable-root="true" contenteditable="true">Notion root</div>
            <div class="ck-editor__editable" contenteditable="true">CKEditor content</div>
            <div id="tinymce" contenteditable="true">TinyMCE content</div>
            <div class="cm-content" contenteditable="true">CodeMirror content</div>
            <div class="monaco-editor"><div contenteditable="true">Monaco content</div></div>
            <div data-rooster-editor="true" contenteditable="true">Rooster content</div>
            <div class="zone-container" contenteditable="true">Feishu zone</div>
            <div class="ace-line" contenteditable="true">Feishu ace</div>
            <div id="editable-message-text" contenteditable="true">Telegram A</div>
            <div class="input-message-input" contenteditable="true">Telegram K</div>
        `);
        const editors = Array.from(doc.querySelectorAll<HTMLElement>('[contenteditable]'));
        expect(editors).toHaveLength(15);
        for (const el of editors) {
            expect(hasManagedRichEditor(el)).toBe(true);
            const snap = captureEditor(el, 'https://example.com/editor');
            expect(snap.site).toBe('generic');
            const before = el.innerHTML;
            expect(applyWritingDraft(snap, 'Replaced', snap.url)).toContain('页面框架托管');
            expect(el.innerHTML).toBe(before);
        }

        // When browser supports DataTransfer + ClipboardEvent and editor handles paste synchronously:
        class FakeDataTransfer {
            data = new Map<string, string>();
            setData(type: string, value: string) { this.data.set(type, value); }
            getData(type: string) { return this.data.get(type) ?? ''; }
        }
        class FakeClipboardEvent extends win.Event {
            clipboardData: FakeDataTransfer;
            constructor(type: string, init: {clipboardData: FakeDataTransfer; bubbles?: boolean; cancelable?: boolean; composed?: boolean}) {
                super(type, init);
                this.clipboardData = init.clipboardData;
            }
        }
        (win as any).DataTransfer = FakeDataTransfer;
        (win as any).ClipboardEvent = FakeClipboardEvent;
        doc.createRange = vi.fn(() => ({selectNodeContents: vi.fn(), collapse: vi.fn()})) as never;
        doc.getSelection = vi.fn(() => ({rangeCount: 0, removeAllRanges: vi.fn(), addRange: vi.fn()})) as never;

        const pm = editors[0];
        pm.addEventListener('paste', (ev: any) => {
            // Simulate ProseMirror normalizing double newlines to single newlines
            pm.textContent = ev.clipboardData.getData('text/plain').replace(/\n\n/gu, '\n');
        });
        const pmSnap = captureEditor(pm, 'https://example.com/editor');
        expect(hasRichMediaContent(pm)).toBe(false);
        expect(applyWritingDraft(pmSnap, 'Line one\n\nLine two', pmSnap.url)).toBeUndefined();
        expect(pm.textContent).toBe('Line one\nLine two');
        // Append mode on managed rich editor prefixes \n\n when non-empty
        expect(applyWritingDraft(pmSnap, 'More text', pmSnap.url, 'append')).toBeUndefined();
        expect(pm.textContent).toBe('\nMore text');

        // Managed rich editor with rich media (<a>) blocks replace/replace-selection BEFORE synthetic paste!
        pm.innerHTML = 'See <a href="https://example.com">link</a>';
        expect(hasRichMediaContent(pm)).toBe(true);
        const pmMediaSnap = captureEditor(pm, 'https://example.com/editor');
        expect(applyWritingDraft(pmMediaSnap, 'Overwrite', pmMediaSnap.url, 'replace')).toContain('复杂格式');
        expect(pm.querySelector('a')).not.toBeNull();
        // Plain contenteditable with rich media ALLOWS append without destroying the link!
        const plainMedia = doc.createElement('div');
        plainMedia.setAttribute('contenteditable', 'true');
        plainMedia.innerHTML = '<a href="https://example.com">keep</a>';
        doc.body.append(plainMedia);
        expect(applyWritingDraft(captureEditor(plainMedia, 'https://example.com/editor'), 'extra', 'https://example.com/editor', 'append')).toBeUndefined();
        expect(plainMedia.querySelector('a')?.textContent).toBe('keep');
        expect(plainMedia.textContent).toContain('extra');
        plainMedia.remove();

        // Editor that ignores paste still returns copy-fallback error cleanly (including when getSelection returns null)
        doc.getSelection = vi.fn(() => null) as never;
        const ignoredSnap = captureEditor(editors[1], 'https://example.com/editor');
        expect(applyWritingDraft(ignoredSnap, 'Ignored', ignoredSnap.url)).toContain('页面框架托管');
    });

    it('restores contenteditable selection offsets, handles <br>/empty elements, empty/clamped ranges, and execCommand fallback', () => {
        const {doc} = page('<textarea id="ta"></textarea><div id="ce" contenteditable="true"><span>Hello </span><!-- note --><br><span></span><span>world</span></div><div id="empty-ce" contenteditable="true"></div><p id="outside">out</p>');
        const ta = doc.querySelector<HTMLTextAreaElement>('#ta')!;
        // Append on empty textarea when setSelectionRange exists & execCommand is undefined
        ta.setSelectionRange = vi.fn();
        const noExecSnap = captureEditor(ta, 'https://example.com/form');
        expect(applyWritingDraft(noExecSnap, 'Seed', noExecSnap.url, 'append')).toBeUndefined();
        expect(ta.value).toBe('Seed');
        ta.value = '';

        // Append on empty textarea with execCommand returning false -> native setter + InputEvent
        doc.execCommand = vi.fn(() => false) as never;
        const emptyTaSnap = captureEditor(ta, 'https://example.com/form');
        expect(applyWritingDraft(emptyTaSnap, 'Hello world', emptyTaSnap.url, 'append')).toBeUndefined();
        expect(ta.value).toBe('Hello world');

        // restoreEditorSelection with null selectionStart on textarea and contenteditable
        restoreEditorSelection({...emptyTaSnap, selectionStart: null, selectionEnd: null});

        // execCommand succeeding on textarea uses native undo path
        ta.selectionStart = 0;
        ta.selectionEnd = 5;
        let lastRange: [number, number] | null = null;
        ta.setSelectionRange = (s: number, e: number) => { lastRange = [s, e]; };
        doc.execCommand = vi.fn((cmd: string, _ui: boolean, text?: string) => {
            if (cmd === 'insertText') { ta.value = `${text} world`; return true; }
            return false;
        }) as never;
        const taSnap = captureEditor(ta, 'https://example.com/form');
        expect(taSnap.selectedText).toBe('Hello');
        expect(taSnap.truncated).toBe(false);
        expect(applyWritingDraft(taSnap, 'Hi', taSnap.url, 'replace-selection')).toBeUndefined();
        expect(ta.value).toBe('Hi world');
        expect(lastRange).toEqual([2, 2]);

        // Focus fallback when focus({preventScroll}) throws
        let firstCall = true;
        const focusSpy = vi.fn(() => { if (firstCall) { firstCall = false; throw new Error('legacy focus'); } });
        ta.focus = focusSpy as never;
        restoreEditorSelection(taSnap);
        expect(focusSpy).toHaveBeenCalledTimes(2);

        // Selection outside element is ignored cleanly by captureEditor
        const ce = doc.querySelector<HTMLElement>('#ce')!;
        const outside = doc.querySelector<HTMLElement>('#outside')!;
        doc.getSelection = vi.fn(() => ({
            rangeCount: 1,
            getRangeAt: () => ({startContainer: outside.firstChild!, startOffset: 0, endContainer: outside.firstChild!, endOffset: 1, toString: () => 'o'}),
            removeAllRanges: vi.fn(),
            addRange: vi.fn(),
        })) as never;
        const outsideSnap = captureEditor(ce, 'https://example.com/form');
        expect(outsideSnap.selectionStart).toBeNull();
        restoreEditorSelection(outsideSnap);

        // Element-level selection offsets in contenteditable (nodeType === 1) + detached text node
        const detachedText = doc.createTextNode('orphan');
        const spans = ce.querySelectorAll('span');
        const elSelection = {
            rangeCount: 1,
            getRangeAt: () => ({
                startContainer: ce,
                startOffset: 0,
                endContainer: ce,
                endOffset: 99,
                toString: () => '',
            }),
            removeAllRanges: vi.fn(),
            addRange: vi.fn(),
        };
        doc.getSelection = vi.fn(() => elSelection) as never;
        const ceElSnap = captureEditor(ce, 'https://example.com/form');
        expect(ceElSnap.selectionStart).toBe(0);
        expect(ceElSnap.selectionEnd).toBe(11);
        expect(ceElSnap.selectedText).toBe('');

        // Caret right before <br> (childNodes[2]) and empty <span> (childNodes[3]) stops at offset 6 instead of falling through to 11!
        const brIndex = Array.from(ce.childNodes).findIndex(n => n.nodeType === 1 && (n as Element).tagName === 'BR');
        doc.getSelection = vi.fn(() => ({
            rangeCount: 1,
            getRangeAt: () => ({startContainer: ce, startOffset: brIndex, endContainer: ce, endOffset: brIndex + 1, toString: () => ''}),
            removeAllRanges: vi.fn(),
            addRange: vi.fn(),
        })) as never;
        const brSnap = captureEditor(ce, 'https://example.com/form');
        expect(brSnap.selectionStart).toBe(6);
        expect(brSnap.selectionEnd).toBe(6);

        // Second-span offset + clamped end > total length + empty textNodes + missing createRange/setStart
        const secondSpanSelection = {
            rangeCount: 1,
            getRangeAt: () => ({
                startContainer: spans[2].firstChild!,
                startOffset: 2,
                endContainer: ce,
                endOffset: 2,
                toString: () => 'rld',
            }),
            removeAllRanges: vi.fn(),
            addRange: vi.fn(),
        };
        doc.getSelection = vi.fn(() => secondSpanSelection) as never;
        const ceSnap2 = captureEditor(ce, 'https://example.com/form');
        expect(ceSnap2.selectionStart).toBe(8);

        // Detached text node inside mocked contains
        const origContains = ce.contains.bind(ce);
        ce.contains = ((n: Node) => n === detachedText || origContains(n)) as never;
        doc.getSelection = vi.fn(() => ({
            rangeCount: 1,
            getRangeAt: () => ({startContainer: detachedText, startOffset: 0, endContainer: detachedText, endOffset: 1, toString: () => ''}),
            removeAllRanges: vi.fn(),
            addRange: vi.fn(),
        })) as never;
        expect(captureEditor(ce, 'https://example.com/form').selectionStart).toBeNull();
        ce.contains = origContains;

        // Valid start with clamped end > total length (startSet=true) AND both > total length (startSet=false)
        const sel = {rangeCount: 0, removeAllRanges: vi.fn(), addRange: vi.fn()};
        const range = {setStart: vi.fn(), setEnd: vi.fn(), selectNodeContents: vi.fn()};
        doc.getSelection = vi.fn(() => sel) as never;
        doc.createRange = vi.fn(() => range) as never;
        restoreEditorSelection({...ceElSnap, selectionStart: 2, selectionEnd: 120});
        restoreEditorSelection({...ceElSnap, selectionStart: 99, selectionEnd: 120});
        expect(range.setStart).toHaveBeenCalled();
        expect(range.setEnd).toHaveBeenCalled();

        // replace-selection when createTextOffsetRange returns null (empty textNodes) falls back to selectNodeContents
        const emptyCe = doc.querySelector<HTMLElement>('#empty-ce')!;
        const emptyCeSnap = captureEditor(emptyCe, 'https://example.com/form');
        emptyCeSnap.selectionStart = 0; emptyCeSnap.selectionEnd = 1;
        restoreEditorSelection(emptyCeSnap);
        expect(applyWritingDraft(emptyCeSnap, 'filled', emptyCeSnap.url, 'replace-selection')).toBeUndefined();
        emptyCe.textContent = '';

        doc.createRange = vi.fn(() => ({selectNodeContents: vi.fn()})) as never;
        restoreEditorSelection({...ceElSnap, selectionStart: 0, selectionEnd: 5});

        doc.createRange = undefined as never;
        expect(applyWritingDraft(captureEditor(emptyCe, 'https://example.com/form'), 'clean', 'https://example.com/form')).toBeUndefined();
    });

    it('resolves initial writing intent across generic, github, gmail and null sites', () => {
        expect(resolveInitialWritingIntent('generic', 'https://example.com', 'hello', 'ctx')).toBe('polish');
        expect(resolveInitialWritingIntent('generic', 'https://example.com', '', 'ctx')).toBe('draft');
        expect(resolveInitialWritingIntent('github', 'https://github.com/o/r/issues/new', '', 'ctx')).toBe('draft');
        expect(resolveInitialWritingIntent('github', 'https://github.com/o/r/issues/1', '', 'ctx')).toBe('reply');
        expect(resolveInitialWritingIntent('github', 'https://github.com/o/r/issues/1', '', '')).toBe('draft');
        expect(resolveInitialWritingIntent(null, 'chrome://settings', '', 'ctx')).toBe('draft');
    });
});

describe('Universal writing shortcut runtime', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        shortcutMocks.writingMounted = false;
        Object.assign(shortcutMocks.config, new Config());
        registerWritingOpenHandler(null);
        registerWritingPanelController(null);
        recordFocusedWritingEditor(null);
        clearPendingWritingOpenTarget();
    });

    it('triggers on-demand mount, toggles closed when panel is already open, tracks focusin, and enforces all guards', async () => {
        const {doc, win} = page('<textarea id="editor">Hello</textarea><div id="plain">Text</div>');
        const editor = doc.querySelector<HTMLElement>('#editor')!;
        const plain = doc.querySelector<HTMLElement>('#plain')!;
        let active: Element | null = editor;
        Object.defineProperty(doc, 'activeElement', {configurable: true, get: () => active});

        // Already aborted signal exits immediately without listening.
        const aborted = new AbortController();
        aborted.abort();
        mountWritingShortcut(aborted.signal, {
            document: doc, getHref: () => 'https://example.com', isSiteDisabled: () => false,
            mount: shortcutMocks.mountWriting, unmount: shortcutMocks.unmountWriting, isMounted: () => shortcutMocks.writingMounted,
        })();

        const controller = new AbortController();
        let siteDisabled = false;
        let href = 'https://example.com/form';
        const syncWriting = mountWritingShortcut(controller.signal, {
            document: doc,
            getHref: () => href,
            isSiteDisabled: () => siteDisabled,
            mount: shortcutMocks.mountWriting,
            unmount: shortcutMocks.unmountWriting,
            isMounted: () => shortcutMocks.writingMounted,
        });
        doc.dispatchEvent(keyEvent(win));
        await vi.waitFor(() => {
            doc.dispatchEvent(new win.Event('focusin', {bubbles: true}));
            expect(getLastFocusedWritingEditor(doc, href)).toBe(editor);
        });
        syncWriting();
        shortcutMocks.config.writing.enabled = false;
        syncWriting();
        shortcutMocks.config.writing.enabled = true;
        syncWriting();
        syncWriting();

        // focusin tracks lastFocusedEditor cleanly and ignores ineligible URL or non-editable focus
        doc.dispatchEvent(new win.Event('focusin', {bubbles: true}));
        active = plain;
        doc.dispatchEvent(new win.Event('focusin', {bubbles: true}));
        expect(getLastFocusedWritingEditor(doc, href)).toBe(editor);
        expect(getLastFocusedWritingEditor(doc, 'chrome://settings')).toBeNull();
        recordFocusedWritingEditor(null);
        expect(getLastFocusedWritingEditor(page('<div>no editor</div>').doc, 'https://github.com/o/r/issues/1')).toBeNull();
        // CSS-hidden editors are skipped in first-class fallback
        const cssHiddenDoc = page('<textarea class="css-none" name="comment[body]"></textarea><textarea class="vis" name="comment[body]"></textarea>').doc;
        cssHiddenDoc.defaultView!.getComputedStyle = ((el: Element) => ({
            display: el.classList.contains('css-none') ? 'none' : 'block',
            visibility: 'visible',
        })) as never;
        expect(getLastFocusedWritingEditor(cssHiddenDoc, 'https://github.com/o/r/issues/1')?.className).toBe('vis');
        href = 'chrome://settings';
        doc.dispatchEvent(new win.Event('focusin', {bubbles: true}));
        href = 'https://example.com/form';
        active = editor;

        // Untrusted, repeat, IME composing, keyCode 229, global disabled, writing disabled, site disabled, ineligible URL, writing disabledDomains, non-matching key, non-editable focus.
        doc.dispatchEvent(keyEvent(win, {isTrusted: false}));
        doc.dispatchEvent(keyEvent(win, {repeat: true}));
        doc.dispatchEvent(keyEvent(win, {isComposing: true}));
        doc.dispatchEvent(keyEvent(win, {keyCode: 229}));
        shortcutMocks.config.on = false; doc.dispatchEvent(keyEvent(win)); shortcutMocks.config.on = true;
        shortcutMocks.config.writing.enabled = false; doc.dispatchEvent(keyEvent(win)); shortcutMocks.config.writing.enabled = true;
        siteDisabled = true; doc.dispatchEvent(keyEvent(win)); siteDisabled = false;
        href = 'chrome://settings'; doc.dispatchEvent(keyEvent(win)); href = 'https://example.com/form';
        shortcutMocks.config.writing.disabledDomains = ['example.com']; doc.dispatchEvent(keyEvent(win)); shortcutMocks.config.writing.disabledDomains = [];
        doc.dispatchEvent(keyEvent(win, {key: 'K', code: 'KeyK'}));
        active = plain; doc.dispatchEvent(keyEvent(win)); active = editor;
        expect(shortcutMocks.mountWriting).not.toHaveBeenCalled();

        // Valid trigger when unmounted: mounts on demand & queues open target.
        const event = keyEvent(win);
        doc.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        expect(shortcutMocks.mountWriting).toHaveBeenCalledOnce();
        const received = vi.fn();
        registerWritingOpenHandler(received);
        expect(received).toHaveBeenCalledWith(editor);
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

        // Repeat press of writingHotkey when panel is already open toggles it closed (even if focus moved inside panel)!
        expect(isWritingPanelOpen()).toBe(false);
        let panelOpen = true;
        const closeSpy = vi.fn(() => { panelOpen = false; });
        registerWritingPanelController({isOpen: () => panelOpen, close: closeSpy});
        active = null;
        const toggleCloseEvent = keyEvent(win);
        doc.dispatchEvent(toggleCloseEvent);
        expect(toggleCloseEvent.defaultPrevented).toBe(true);
        expect(closeSpy).toHaveBeenCalledWith(true);
        expect(received).toHaveBeenCalledTimes(1);
        active = editor;

        // When already mounted and panel is closed: delivers directly without re-mounting.
        shortcutMocks.writingMounted = true;
        doc.dispatchEvent(keyEvent(win));
        expect(shortcutMocks.mountWriting).toHaveBeenCalledOnce();
        expect(received).toHaveBeenCalledTimes(2);

        // Mount failure clears pending target cleanly.
        registerWritingOpenHandler(null);
        shortcutMocks.writingMounted = false;
        shortcutMocks.mountWriting.mockRejectedValueOnce(new Error('mount failed'));
        doc.dispatchEvent(keyEvent(win));
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
        const lateHandler = vi.fn();
        registerWritingOpenHandler(lateHandler);
        expect(lateHandler).not.toHaveBeenCalled();

        // Abort unmounts when mounted.
        shortcutMocks.writingMounted = true;
        controller.abort();
        expect(shortcutMocks.unmountWriting).toHaveBeenCalledOnce();

        // Abort when not mounted does not call unmount.
        const second = new AbortController();
        shortcutMocks.writingMounted = false;
        mountWritingShortcut(second.signal, {
            document: doc, getHref: () => href, isSiteDisabled: () => false,
            mount: shortcutMocks.mountWriting, unmount: shortcutMocks.unmountWriting, isMounted: () => shortcutMocks.writingMounted,
        });
        second.abort();
        expect(shortcutMocks.unmountWriting).toHaveBeenCalledOnce();
    });

    it('coalesces rapid double-presses while mount is in-flight and cancels in-flight mount cleanly on abort', async () => {
        const {doc, win} = page('<textarea id="first"></textarea><textarea id="second"></textarea>');
        const first = doc.querySelector<HTMLElement>('#first')!;
        const second = doc.querySelector<HTMLElement>('#second')!;
        let active: Element | null = first;
        Object.defineProperty(doc, 'activeElement', {configurable: true, get: () => active});

        let resolveMount!: () => void;
        const mount = vi.fn(() => new Promise<void>(resolve => { resolveMount = resolve; }));
        const unmount = vi.fn();
        const controller = new AbortController();
        mountWritingShortcut(controller.signal, {
            document: doc, getHref: () => 'https://example.com', isSiteDisabled: () => false,
            mount, unmount, isMounted: () => false,
        });

        doc.dispatchEvent(keyEvent(win));
        active = second;
        doc.dispatchEvent(keyEvent(win));
        expect(mount).toHaveBeenCalledOnce();
        resolveMount();
        await Promise.resolve(); await Promise.resolve();
        const handler = vi.fn();
        registerWritingOpenHandler(handler);
        expect(handler).toHaveBeenCalledOnce();
        expect(handler).toHaveBeenCalledWith(second);
        registerWritingOpenHandler(null);

        let rejectInFlight!: (error: Error) => void;
        mount.mockImplementationOnce(() => new Promise<void>((_res, rej) => { rejectInFlight = rej; }));
        doc.dispatchEvent(keyEvent(win));
        expect(mount).toHaveBeenCalledTimes(2);
        controller.abort();
        expect(unmount).toHaveBeenCalledOnce();

        const fresh = new AbortController();
        mountWritingShortcut(fresh.signal, {
            document: doc, getHref: () => 'https://example.com', isSiteDisabled: () => false,
            mount: vi.fn(() => new Promise<void>(() => {})), unmount: vi.fn(), isMounted: () => false,
        });
        active = first;
        doc.dispatchEvent(keyEvent(win));
        rejectInFlight(new Error('stale failure'));
        await Promise.resolve(); await Promise.resolve();
        const freshHandler = vi.fn();
        registerWritingOpenHandler(freshHandler);
        expect(freshHandler).toHaveBeenCalledWith(first);
        registerWritingOpenHandler(null);
        fresh.abort();
    });

    it('uses global document and window.location defaults when omitted', () => {
        const {doc, win} = page('<textarea id="ed"></textarea>');
        vi.stubGlobal('document', doc);
        vi.stubGlobal('window', {location: {href: 'https://example.com/'}});
        Object.defineProperty(doc, 'activeElement', {configurable: true, value: doc.querySelector('#ed')});
        const controller = new AbortController();
        mountWritingShortcut(controller.signal, {
            isSiteDisabled: () => false,
            mount: shortcutMocks.mountWriting,
            unmount: shortcutMocks.unmountWriting,
            isMounted: () => shortcutMocks.writingMounted,
        });
        doc.dispatchEvent(keyEvent(win));
        expect(shortcutMocks.mountWriting).toHaveBeenCalledOnce();
        controller.abort();
        vi.unstubAllGlobals();
    });
});

describe('Bidirectional writing hotkey conflict checks', () => {
    it('detects conflicts across clickSelection, quickTranslationProfiles normalization, and translation shortcuts', () => {
        const config = new Config();
        config.writing.enabled = true;
        config.writing.writingHotkey = 'Alt+Shift+W';
        expect(findClickSelectionHotkeyConflict(config, 'Alt+Shift+W')).toBe('写作助手');
        config.writing.enabled = false;
        expect(findClickSelectionHotkeyConflict(config, 'Alt+Shift+W')).toBe('');

        const normalized = normalizeConfig({
            ...new Config(),
            writing: {...new Config().writing, enabled: true, writingHotkey: 'Alt+Shift+W'},
            quickTranslationProfiles: [{
                id: 'q-writing', enabled: true, action: 'hover', hotkey: 'Alt+Shift+W',
                service: '', model: '', targetLanguage: '', displayMode: 'inherit', fullPageMode: 'inherit',
            }],
        });
        expect(normalized.quickTranslationProfiles[0].enabled).toBe(false);

        const reactiveConfig = ref(new Config());
        reactiveConfig.value.writing.enabled = true;
        reactiveConfig.value.writing.writingHotkey = 'Alt+Shift+W';
        const scope = effectScope();
        const shortcuts = scope.run(() => useTranslationShortcutSettings(reactiveConfig))!;
        expect(shortcuts.quickTranslationConflictMessage('Alt+Shift+W')).toContain('quickTranslation.legacyConflictEdit');
        reactiveConfig.value.writing.writingHotkey = '';
        expect(shortcuts.quickTranslationConflictMessage('Alt+Shift+W')).toBe('');
        scope.stop();
    });

    it('logs warning without crashing when lazy editors chunk fails to load', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.resetModules();
        vi.doMock('@/src/features/writing-assistant/editors', () => { throw new Error('chunk missing'); });
        try {
            const fresh = await import('@/src/features/writing-assistant/shortcutRuntime');
            const ctrl = new AbortController();
            const {doc} = page('<textarea id="e"></textarea>');
            fresh.mountWritingShortcut(ctrl.signal, {
                document: doc, getHref: () => 'https://example.com', isSiteDisabled: () => false,
                mount: async () => {}, unmount: () => {}, isMounted: () => false,
            });
            await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledWith('[FluentRead] 写作编辑框检测模块加载失败', expect.any(Error)));
            ctrl.abort();
        } finally {
            vi.doUnmock('@/src/features/writing-assistant/editors');
            warnSpy.mockRestore();
        }
    });
});
