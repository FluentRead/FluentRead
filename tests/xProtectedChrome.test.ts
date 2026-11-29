/**
 * @file tests/xProtectedChrome.test.ts
 * 文件职责：验证 X / Twitter 跨正文与全节点范围的用户名、@handle、行内 @ 提及、状态时间戳/浏览量、原生 Grok 翻译按钮保护，以及纯 @ 提及与含英文短语中文推文的跳过边界。
 * 主要内容：覆盖 classifyXProtectedChromeElement 与 withXProtectedChrome 的全部路径（含焦贴/回复/引用/侧栏/无链接主页头/头像佐证/自定义覆盖与停用/扫描上限/扩展自有节点与正文近邻反例），并验证正文内 @mention 仅保原文而不切碎英文推文。
 * 模块边界：纯 linkedom + core 单测，不访问网络、不启动浏览器。
 */
import {parseHTML} from 'linkedom';
import {describe, expect, it} from 'vitest';
import {builtinSiteRulePack} from '@/src/core/site-adaptation/catalog';
import {composeSiteAdapters} from '@/src/core/site-adaptation/compiler';
import {classifyXProtectedChromeElement, withXProtectedChrome} from '@/src/core/site-adaptation/xProtectedChrome';
import {TranslationCandidateCore} from '@/src/core/translation/engine';
import {extractTranslationText, extractTranslationTextFromNodes, isMeaningfulTranslationText} from '@/src/core/translation/text';
import {applyTranslationsToSnapshot, createTranslationSourceSnapshot} from '@/src/core/translation/serialization';
import {shouldSkipTranslationForTarget} from '@/src/core/language/detect';
import {identifyTextLanguage} from '@/src/core/language/identify';
import type {SiteAdaptationSettings} from '@/src/core/site-adaptation/types';
import type {TranslationSiteAdapter} from '@/src/core/translation/types';

const X_URL = new URL('https://x.com/magpie_router/status/2126883288350642203');
const DEFAULT_SETTINGS: SiteAdaptationSettings = {
    enabled: true,
    disabledRuleIds: [],
    custom: {version: 1, rules: []},
};

function makeDoc(html: string): Document {
    return parseHTML(`<html><body>${html}</body></html>`).document as unknown as Document;
}

function makeCore(scope: 'content' | 'all' = 'content', url = X_URL, settings = DEFAULT_SETTINGS): TranslationCandidateCore {
    return new TranslationCandidateCore({
        url,
        scope,
        adapters: composeSiteAdapters(builtinSiteRulePack, settings),
    });
}

describe('X 用户名、@handle、元数据与关键界面保护 (xProtectedChrome)', () => {
    const modernXPageHtml = `
        <main>
            <article id="reply-magpie">
                <div class="flex items-start gap-2">
                    <a class="x-link" href="/magpie_router">
                        <div class="x-avatar"><img alt="@magpie_router" src="https://pbs.twimg.com/a.jpg"></div>
                    </a>
                    <div class="flex flex-1 flex-col">
                        <div class="x-middot-group flex items-center gap-1">
                            <div class="flex items-center gap-1">
                                <a id="author-link" class="x-link" href="/magpie_router"><div id="author-name" class="font-bold">Magpie</div></a>
                                <span aria-label="认证账号"><svg><use href="#icon-verified"></use></svg></span>
                                <a id="handle-link" class="x-link" href="/magpie_router"><span id="handle-text" class="text-secondary">@magpie_router</span></a>
                            </div>
                            <a id="relative-time" href="/magpie_router/status/2126883288350642203">39分钟</a>
                        </div>
                        <div class="flex items-center gap-1">
                            <span><svg data-icon="icon-grok-logo"><path d="M0 0"></path></svg></span>
                            <button id="grok-translate" type="button"><span>显示翻译</span></button>
                        </div>
                        <div id="zh-reply" dir="auto">
                            <a id="inline-mention-zh" class="x-link" href="/geoqiao">@geoqiao</a>
                            <span> 谢谢整理！确实，human driven 怎么界定最终还是 Google 说了算，我们没法保证。</span>
                        </div>
                        <div id="en-reply" dir="auto">
                            <a id="inline-mention-en" class="x-link" href="/geoqiao">@geoqiao</a>
                            <span> Thanks for sharing this helpful summary with everyone today!</span>
                        </div>
                        <div id="mention-only-links" dir="auto">
                            <a class="x-link" href="/geoqiao">@geoqiao</a>
                            <span> </span>
                            <a class="x-link" href="/magpie_router">@magpie_router</a>
                        </div>
                        <div id="mention-only-plain" dir="auto">@geoqiao @magpie_router 👍</div>
                        <div>
                            <a id="views-link" data-base-ui-tooltip-trigger="" href="/magpie_router/status/2126883288350642203">
                                <div>129.4万</div>
                                <div id="views-label">浏览量</div>
                            </a>
                            <a id="analytics-link" href="/magpie_router/status/2126883288350642203/analytics">View post engagements</a>
                        </div>
                        <div id="engagement-bar">
                            <div data-engagement-action="reply"><a href="/compose/post"><span>1</span></a></div>
                            <div data-engagement-action="retweet"><button type="button"><span>2</span></button></div>
                            <div data-engagement-action="like"><button type="button"><span>3</span></button></div>
                        </div>
                    </div>
                </div>
            </article>
            <section id="profile-header">
                <div class="profile-identity">
                    <h1 id="unlinked-profile-name">Magpie</h1>
                    <span id="unlinked-profile-handle">@magpie_router</span>
                </div>
                <div class="profile-wrapped">
                    <div><span id="wrapped-profile-name">Magpie Router</span></div>
                    <span>@magpie_router</span>
                </div>
            </section>
            <div data-testid="User-Name"><a href="/legacy_user"><span>Legacy Name</span></a><span>@legacy_user</span></div>
        </main>
        <aside>
            <section>
                <h2>相关用户</h2>
                <div class="flex flex-col">
                    <div class="items-center justify-between">
                        <a id="sidebar-user" href="/thsottiaux">
                            <span id="sidebar-name" class="font-bold">Tibo</span>
                            <span id="sidebar-handle">@<!-- -->thsottiaux</span>
                        </a>
                    </div>
                    <div id="sidebar-bio" class="line-clamp-4">Codex &amp; ChatGPT @OpenAI</div>
                </div>
            </section>
        </aside>
    `;

    it.each(['content', 'all'] as const)('在 %s 范围下全面阻止用户名、@handle、原生翻译按钮、浏览量与时间戳被翻译', scope => {
        const doc = makeDoc(modernXPageHtml);
        const core = makeCore(scope);
        const discovered = core.discover(doc);
        const sources = discovered.map(candidate => (
            candidate.nodes
                ? extractTranslationTextFromNodes(candidate.nodes, core.shouldStayOriginal)
                : extractTranslationText(candidate.element, core.shouldStayOriginal)
        ));

        // 用户名、句柄、原生「显示翻译」、浏览量、分析链接、时间戳与纯 @ 提及全部不得进入待译候选
        for (const id of [
            'author-name', 'handle-text', 'relative-time', 'grok-translate',
            'views-label', 'analytics-link', 'unlinked-profile-name', 'wrapped-profile-name',
            'sidebar-name', 'sidebar-handle', 'mention-only-links', 'mention-only-plain',
        ]) {
            const el = doc.getElementById(id)!;
            expect(discovered.some(candidate => candidate.element === el || el.contains(candidate.element)), `${scope}:${id}`).toBe(false);
            expect(core.resolve(el.firstChild ?? el), `${scope}:hover:${id}`).toBeNull();
        }
        expect(sources.join('\n')).not.toMatch(/Magpie|@magpie_router|显示翻译|浏览量|Tibo|thsottiaux|Legacy Name/u);

        // 中文推文可被发现但在语言预检阶段必须跳过，英文推文仅提取除 @geoqiao 之外的正文
        const enReply = doc.getElementById('en-reply')!;
        const enCandidate = discovered.find(candidate => candidate.element === enReply)!;
        expect(enCandidate).toBeDefined();
        const snapshot = createTranslationSourceSnapshot(enReply, core.shouldStayOriginal);
        expect(snapshot.slots.map(slot => slot.source)).toEqual(['Thanks for sharing this helpful summary with everyone today!']);
        const rendered = applyTranslationsToSnapshot(snapshot, ['感谢今天与大家分享这份有用的总结！']);
        expect(rendered).toContain('@geoqiao');
        expect(rendered).toContain('感谢今天与大家分享这份有用的总结！');

        const zhReply = doc.getElementById('zh-reply')!;
        const zhSource = extractTranslationText(zhReply, core.shouldStayOriginal);
        expect(shouldSkipTranslationForTarget(zhSource, 'zh-Hans', ['zh-Hans'])).toBe(true);
        expect(shouldSkipTranslationForTarget(zhSource, 'en', ['en'])).toBe(false);
    });

    it('覆盖头像 alt 佐证、无链接句柄、查询参数、自有译文跳过、扫描上限、保留路由与非 X 域名边界', () => {
        const doc = makeDoc(`
            <article>
                <div class="avatar-paired">
                    <div class="x-avatar"><img alt="@avatar_only" src="/a.png"></div>
                    <a id="avatar-name" href="/avatar_only?tab=posts">Avatar Author</a>
                </div>
                <div class="leaf-handle-paired">
                    <a id="leaf-name" href="/leaf_user">Leaf Author</a>
                    <span>@leaf_user</span>
                </div>
                <div class="same-anchor-owned">
                    <a id="owned-child-anchor" href="/owned_user">
                        <font data-fr-translation-owned="true">译</font>
                        <span>Owned Author</span>
                        <span>@owned_user</span>
                    </a>
                </div>
                <div class="prose-boundary">
                    <a id="prose-wrapping-anchor" href="/wrap_user"><div dir="auto">Wrapped body</div></a>
                    <span>@wrap_user</span>
                </div>
                <div class="owned-wrap" data-fr-translation-owned="true">
                    <a id="inside-owned" href="/owned_user"><span>@owned_user</span></a>
                </div>
                <a id="reserved-route" href="/explore"><span>Explore</span></a>
                <a id="non-profile" href="https://example.test/magpie"><span>External</span></a>
                <a id="empty-anchor" href="/empty_user">   </a>
                <a id="long-status" data-base-ui-tooltip-trigger="" href="/magpie_router/status/1">A very long non-metadata status description exceeding forty characters easily</a>
                <a id="untriggered-status" href="/magpie_router/status/2">39分钟</a>
                <a id="unpaired-profile" href="/solo_user">Solo Readable Label</a>
                <div id="deep-scan-root">
                    <a id="budget-name" href="/budget_user">Budget User</a>
                    <div id="noise-box">${'<span>x</span>'.repeat(110)}</div>
                    <span>@budget_user</span>
                </div>
                <div id="deep-text-root">
                    <a id="long-text-anchor" href="/long_user">${'<span>a</span>'.repeat(70)}</a>
                </div>
                <div dir="auto"><a id="prose-non-mention" href="/magpie_router">Magpie docs</a></div>
                <div role="dialog"><div id="dialog-stop">Dialog Title</div></div>
                <section><h1 id="section-stop">Section Title</h1></section>
                <p id="non-heading-tag">Paragraph</p>
                <div id="handle-as-name">@plain_handle</div>
                <div id="too-long-name">${'A'.repeat(55)}</div>
                <div id="no-sibling-name">Orphan Name</div>
                <div id="owned-sibling-wrap"><span id="owned-sib-name">Name</span><span data-fr-translation-owned="true">@x</span></div>
                <div id="skip-owned-in-scan">
                    <a id="skip-owned-a" href="/skip_user">Skip User</a>
                    <div data-fr-translation-owned="true"><span>@skip_user</span></div>
                    <div dir="auto"><span>@skip_user</span></div>
                    <a><span>no href link</span></a>
                    <a href="/other_user"><span>@other_user</span></a>
                    <div class="x-avatar"><img alt="@other_user" src="/b.png"></div>
                    <img alt="@skip_user" src="/not-avatar.png">
                    <span>@skip_user</span>
                </div>
                <div id="trailing-skip-only">
                    <a id="trailing-anchor" href="/trailing_user">Trailing User</a>
                </div>
            </article>
        `);

        expect(classifyXProtectedChromeElement(doc.getElementById('avatar-name')!)).toBe('author');
        expect(classifyXProtectedChromeElement(doc.getElementById('leaf-name')!)).toBe('author');
        expect(classifyXProtectedChromeElement(doc.getElementById('owned-child-anchor')!)).toBe('author');
        expect(classifyXProtectedChromeElement(doc.getElementById('skip-owned-a')!)).toBe('author');
        expect(classifyXProtectedChromeElement(doc.getElementById('trailing-anchor')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('prose-wrapping-anchor')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('inside-owned')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('reserved-route')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('non-profile')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('empty-anchor')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('long-status')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('untriggered-status')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('unpaired-profile')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('budget-name')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('long-text-anchor')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('prose-non-mention')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('dialog-stop')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('section-stop')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('non-heading-tag')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('handle-as-name')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('too-long-name')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('no-sibling-name')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('owned-sib-name')!)).toBeNull();

        // 停用或同名自定义覆盖 x-protected-chrome 时撤销内置装饰；非 X 域名不触发保护
        const disabled = composeSiteAdapters(builtinSiteRulePack, {
            ...DEFAULT_SETTINGS,
            disabledRuleIds: ['x-protected-chrome'],
        });
        expect(disabled.some(adapter => adapter.id === 'x-protected-chrome')).toBe(false);

        const rawAdapter: TranslationSiteAdapter = {
            id: 'x-protected-chrome',
            matches: url => url.hostname === 'x.com',
            decide: () => ({kind: 'pass'}),
        };
        const wrapped = withXProtectedChrome(rawAdapter);
        expect(wrapped.decide(doc.getElementById('avatar-name')!, {url: new URL('https://example.test/avatar_only')})).toEqual({kind: 'pass'});
        expect(wrapped.shouldStayOriginal!(doc.getElementById('avatar-name')!, {url: new URL('https://example.test/avatar_only')})).toBe(false);
        expect(wrapped.decide(doc.getElementById('avatar-name')!, {url: X_URL})).toEqual({kind: 'prune-subtree', reason: 'x-protected-chrome:author'});
        expect(wrapped.shouldStayOriginal!(doc.getElementById('avatar-name')!, {url: X_URL})).toBe(true);
    });

    it('纯 @提及、多 @提及与 @提及加表情/数字/链接在文本有效性与语言识别中一律跳过', () => {
        for (const text of [
            '@geoqiao',
            '@geoqiao @magpie_router',
            '@geoqiao @magpie_router @elonmusk',
            '@geoqiao, @magpie_router',
            '@geoqiao 👍',
            '@geoqiao +1',
            '@geoqiao https://t.co/abc123',
            '@alice@mastodon.social @bob.eth',
        ]) {
            expect(isMeaningfulTranslationText(text), text).toBe(false);
            if (!text.includes('https://')) {
                expect(identifyTextLanguage(text).status, text).toBe('empty');
                expect(shouldSkipTranslationForTarget(text, 'zh-Hans'), text).toBe(true);
                expect(shouldSkipTranslationForTarget(text, 'en'), text).toBe(true);
            }
        }
        // 带有真实外语或中文正文时仍保持可判定
        expect(isMeaningfulTranslationText('@geoqiao Thanks!')).toBe(true);
        expect(isMeaningfulTranslationText('@geoqiao 好的')).toBe(true);
        expect(shouldSkipTranslationForTarget('@geoqiao Thanks!', 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget('@geoqiao 好的', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('@geoqiao 哈哈', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('@geoqiao 好的', 'en')).toBe(false);
    });
});
