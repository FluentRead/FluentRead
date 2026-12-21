/**
 * @file tests/xProtectedChrome.test.ts
 * 文件职责：验证 X / Twitter 跨正文与全节点范围（含侧边栏开关）的左侧导航栏、右侧非简介挂件、作者显示名、@handle、行内 @ 提及、状态时间戳/浏览量、原生 Grok 翻译栏与底部登录引导保护，以及纯 @ 提及和含小写英文品牌中文推文的跳过边界。
 * 主要内容：覆盖 2026-11 实站 x-web DOM（含 <div dir="auto"> 作者名、无 .x-link 链接、「浏览」标签、左侧 data-rail-overflow、右侧 X 上的直播 / 相关用户 / 有什么新鲜事 / 页脚）与经典 DOM 的全部路径，以及自定义覆盖、停用、扫描上限、嵌入文章 aside 反例与纯 @ 提及跳过。
 * 模块边界：纯 linkedom + core 单测，不访问网络、不启动浏览器。
 */
import {parseHTML} from 'linkedom';
import {describe, expect, it, vi} from 'vitest';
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

const X_URL = new URL('https://x.com/OrganicGPT/status/2126923303889625344');
const DEFAULT_SETTINGS: SiteAdaptationSettings = {
    enabled: true,
    disabledRuleIds: [],
    custom: {version: 1, rules: []},
};

function makeDoc(html: string): Document {
    return parseHTML(`<html><body>${html}</body></html>`).document as unknown as Document;
}

function makeCore(
    scope: 'content' | 'all' = 'content',
    url = X_URL,
    settings = DEFAULT_SETTINGS,
    includeSidebarRegions = false,
): TranslationCandidateCore {
    return new TranslationCandidateCore({
        url,
        scope,
        includeSidebarRegions,
        adapters: composeSiteAdapters(builtinSiteRulePack, settings),
    });
}

describe('X 侧边栏、用户名、@handle、元数据与关键界面保护 (xProtectedChrome)', () => {
    const live2026XPageHtml = `
        <div id="left-rail-shell" class="sticky flex flex-col">
            <h1><a aria-label="X" href="/home"><svg data-icon="icon-logo-x"></svg></a></h1>
            <div data-rail-overflow="">
                <nav aria-label="主要">
                    <a href="/home"><span id="nav-home">Home</span></a>
                    <a href="/i/grok"><span id="nav-grok">Grok</span></a>
                    <a href="/i/premium_sign_up"><span id="nav-premium">Premium</span></a>
                    <a href="/explore"><span id="nav-explore">Explore</span></a>
                </nav>
            </div>
            <a id="nav-compose" href="/compose/post"><span>Post</span></a>
            <button id="account-switcher" type="button"><span>Behnam</span><span>@OrganicGPT</span></button>
        </div>
        <header role="banner" id="legacy-banner">
            <nav role="navigation"><a href="/i/grok"><span id="legacy-grok">Grok</span></a></nav>
            <div data-testid="SideNav_AccountSwitcher_Button"><span id="legacy-account">Behnam</span></div>
        </header>
        <div data-slot="xds-dock"><button id="qr-dock" type="button">Get the app</button></div>
        <main>
            <div data-top-chrome="">
                <button type="button" aria-label="Back"><svg data-icon="icon-arrow-left"></svg></button>
                <h2 id="top-chrome-title"><span>Post</span></h2>
                <a id="top-login" href="/i/jf/onboarding/web?mode=login">Log in</a>
            </div>
            <div role="status" aria-label="Loading posts"><span id="loading-status">Loading posts</span></div>
            <article id="focal-post">
                <div class="flex gap-2">
                    <div data-post-avatar="true"><a href="/OrganicGPT"><div class="x-avatar"><img alt="@OrganicGPT" src="/a.jpg"></div></a></div>
                    <div class="flex flex-1 flex-col">
                        <div class="flex flex-col items-start min-w-0">
                            <span class="flex shrink-0 items-center gap-1">
                                <a href="/OrganicGPT" data-status="active"><div id="focal-author" dir="auto" class="max-w-full text-body font-bold text-primary block truncate min-w-0">Behnam</div></a>
                                <div><span role="button" aria-label="认证账号"><svg aria-label="认证账号"></svg></span></div>
                            </span>
                            <span class="flex items-center gap-2">
                                <a href="/OrganicGPT" data-status="active"><span id="focal-handle" class="text-secondary">@OrganicGPT</span></a>
                            </span>
                        </div>
                        <button id="focal-more" type="button" data-slot="xds-menu-trigger" aria-label="更多">More</button>
                        <div class="flex items-center gap-1">
                            <span><svg data-icon="icon-logo-grok"></svg></span>
                            <button id="grok-translate-new" type="button"><span>Translate post</span></button>
                        </div>
                        <div id="focal-body" dir="auto" class="max-w-full text-lead font-normal text-primary whitespace-pre-wrap wrap-anywhere">
                            <span>Crazy how the only thing stopping folks from switching over to Gemini is the risk of having their Gmail account banned by Google for using Gemini 😂</span>
                        </div>
                        <div class="text-secondary flex items-center">
                            <span><a id="focal-time" href="/OrganicGPT/status/2126923303889625344" data-base-ui-tooltip-trigger="">14:16 · 2026年11月29日</a></span>
                            <span>·</span>
                            <a id="focal-views" href="/OrganicGPT/status/2126923303889625344" data-base-ui-tooltip-trigger="">
                                <div>16.4万</div>
                                <div id="focal-views-label">浏览</div>
                            </a>
                        </div>
                    </div>
                </div>
                <div id="engagement-bar" role="group">
                    <div data-engagement-action="reply"><a href="/compose/post"><span>147</span></a></div>
                    <div data-engagement-action="retweet"><button type="button"><span>224</span></button></div>
                    <div data-engagement-action="like"><button type="button"><span>5326</span></button></div>
                    <div data-engagement-action="bookmark"><button type="button"><span>205</span></button></div>
                </div>
            </article>
            <article id="reply-francisco">
                <div class="flex items-start gap-2">
                    <a class="x-link" href="/raise_my_nuts">
                        <div class="x-avatar"><img alt="@raise_my_nuts" src="/b.jpg"></div>
                    </a>
                    <div class="flex flex-1 flex-col">
                        <div class="x-middot-group flex items-center gap-1">
                            <div class="flex items-center gap-1">
                                <span><a id="reply-author-link" href="/raise_my_nuts"><div id="reply-author" dir="auto" class="font-bold text-primary truncate">Francisco</div></a></span>
                                <span><a id="reply-handle-link" href="/raise_my_nuts"><span id="reply-handle" class="text-secondary">@raise_my_nuts</span></a></span>
                            </div>
                            <span><a id="reply-time" data-base-ui-tooltip-trigger="" href="/raise_my_nuts/status/2126951718109982925">1小时</a></span>
                        </div>
                        <div class="flex items-center gap-1">
                            <span><svg data-icon="icon-grok-logo"></svg></span>
                            <span id="grok-translated-from">Translated from English</span>
                            <button id="grok-show-original" type="button"><span>Show original</span></button>
                        </div>
                        <div id="zh-gemini-reply" dir="auto" class="whitespace-pre-wrap">
                            <span>什么样的行为会让你被 gemini（以及谷歌）封号？我是真心在用 gemini，所以不会去那边问</span>
                        </div>
                        <div id="en-mention-reply" dir="auto" class="whitespace-pre-wrap">
                            <a id="inline-mention-en" href="/OrganicGPT">@OrganicGPT</a>
                            <span> Honestly, agy has come a long way and works great for daily workflows.</span>
                        </div>
                        <div id="zh-human-driven-reply" dir="auto" class="whitespace-pre-wrap">
                            <a id="inline-mention-zh" href="/geoqiao">@geoqiao</a>
                            <span> 谢谢整理！确实，human driven 怎么界定最终还是 Google 说了算，我们没法保证。</span>
                        </div>
                        <div id="mention-only-links" dir="auto" class="whitespace-pre-wrap">
                            <a href="/geoqiao">@geoqiao</a><span> </span><a href="/OrganicGPT">@OrganicGPT</a>
                        </div>
                        <div id="mention-only-plain" dir="auto" class="whitespace-pre-wrap">@geoqiao @OrganicGPT 👍</div>
                        <a id="analytics-link" href="/raise_my_nuts/status/2126951718109982925/analytics">View post engagements</a>
                        <a id="likes-link" href="/raise_my_nuts/status/2126951718109982925/likes">Likes</a>
                    </div>
                </div>
                <aside id="article-embedded-aside">
                    <p id="article-aside-note">An embedded editorial note inside an article remains readable prose.</p>
                </aside>
            </article>
            <section id="profile-header">
                <div class="profile-identity">
                    <h1 id="unlinked-profile-name">Behnam</h1>
                    <span id="unlinked-profile-handle">@OrganicGPT</span>
                </div>
                <div class="profile-dir-auto">
                    <div id="unlinked-dir-auto-name" dir="auto">Eli Gaultney</div>
                    <span>@eligaultney</span>
                </div>
                <div class="profile-wrapped">
                    <div><span id="wrapped-profile-name">Magpie Router</span></div>
                    <span>@magpie_router</span>
                </div>
            </section>
            <div data-testid="User-Name"><a href="/legacy_user"><span>Legacy Name</span></a><span>@legacy_user</span></div>
            <div data-testid="socialContext"><span id="social-context">Behnam reposted</span></div>
            <aside id="logged-out-bottom-gate" class="fixed bottom-0">
                <h2 id="gate-heading">See all replies</h2>
                <a id="gate-cta" href="/i/jf/onboarding/web?mode=login">Continue to X</a>
            </aside>
        </main>
        <aside id="right-sidebar">
            <form role="search"><input data-testid="SearchBox_Search_Input" placeholder="Search"></form>
            <section id="live-on-x-card">
                <h2 id="live-heading">Live on X</h2>
                <div>
                    <a id="live-host" href="/AJEnglish"><span>Al Jazeera</span></a>
                    <div id="live-title">LIVE: AL JAZEERA ENGLISH BROADCAST</div>
                    <div id="live-comment">EXPOSED: Major policy update in Washington</div>
                </div>
            </section>
            <section id="relevant-people-card">
                <h2 id="relevant-heading">Relevant people</h2>
                <div>
                    <div class="flex items-start gap-2">
                        <a aria-label="Behnam" href="/OrganicGPT"><div class="x-avatar"><img alt="Behnam" src="/a.jpg"></div></a>
                        <div class="flex flex-1 flex-col gap-1">
                            <div class="flex items-center justify-between gap-2">
                                <a id="sidebar-user" href="/OrganicGPT" class="flex flex-col">
                                    <span id="sidebar-name">Behnam</span>
                                    <span id="sidebar-handle">@<!-- -->OrganicGPT</span>
                                </a>
                                <a id="sidebar-follow" href="/i/jf/onboarding/web?mode=login&redirect_after_login=%2FOrganicGPT">Follow</a>
                            </div>
                            <div id="sidebar-bio-v3" dir="auto" class="max-w-full text-body font-normal text-primary line-clamp-3 whitespace-pre-wrap wrap-anywhere">
                                <span>self-reflecting star dust · ai tinkerer · keyboard shortcut elitist</span>
                            </div>
                        </div>
                    </div>
                </div>
            </section>
            <section id="legacy-relevant-card">
                <h2>Relevant people legacy</h2>
                <div><div><div>
                    <div class="items-center justify-between">
                        <a href="/thsottiaux"><span id="sidebar-name-legacy">Tibo</span><span>@thsottiaux</span></a>
                    </div>
                    <div id="sidebar-bio-v4" class="line-clamp-4">Codex &amp; ChatGPT <a id="bio-mention" href="/OpenAI">@OpenAI</a></div>
                </div></div></div>
            </section>
            <section id="trends-card">
                <h2 id="trends-heading">What's happening</h2>
                <div data-testid="trend"><span id="trend-category">Trending in Taiwan</span><span id="trend-tag">#Cats</span></div>
                <a id="trends-more" href="/explore">Show more</a>
            </section>
            <section id="signup-card">
                <h2 id="signup-heading">New to X?</h2>
                <p id="signup-copy">Sign up now to get your own personalized timeline!</p>
                <a href="/i/jf/onboarding/web?mode=signup">Create account</a>
            </section>
            <nav aria-label="页脚">
                <a id="footer-terms" href="/tos">Terms of Service</a>
                <span id="footer-copy">© 2026 X Corp.</span>
            </nav>
        </aside>
    `;

    it.each([
        ['content', false],
        ['content', true],
        ['all', false],
    ] as const)('在 scope=%s includeSidebar=%s 下全面保护侧边栏、用户名、@handle、原生翻译栏、时间戳、浏览量与右侧挂件，仅翻译正文与用户简介', (scope, includeSidebar) => {
        const doc = makeDoc(live2026XPageHtml);
        const core = makeCore(scope, X_URL, DEFAULT_SETTINGS, includeSidebar);
        const discovered = core.discover(doc);
        const sources = discovered.map(candidate => (
            candidate.nodes
                ? extractTranslationTextFromNodes(candidate.nodes, core.shouldStayOriginal)
                : extractTranslationText(candidate.element, core.shouldStayOriginal)
        ));

        for (const id of [
            'nav-home', 'nav-grok', 'nav-premium', 'nav-explore', 'nav-compose', 'account-switcher',
            'legacy-grok', 'legacy-account', 'qr-dock', 'top-chrome-title', 'top-login', 'loading-status',
            'focal-author', 'focal-handle', 'focal-more', 'grok-translate-new', 'focal-time', 'focal-views-label',
            'reply-author', 'reply-handle', 'reply-time', 'grok-translated-from', 'grok-show-original',
            'mention-only-links', 'mention-only-plain', 'analytics-link', 'likes-link',
            'unlinked-profile-name', 'unlinked-dir-auto-name', 'wrapped-profile-name', 'social-context',
            'gate-heading', 'gate-cta',
            'live-heading', 'live-host', 'live-title', 'live-comment',
            'relevant-heading', 'sidebar-name', 'sidebar-handle', 'sidebar-follow', 'sidebar-name-legacy',
            'trends-heading', 'trend-category', 'trend-tag', 'trends-more',
            'signup-heading', 'signup-copy', 'footer-terms', 'footer-copy',
        ]) {
            const el = doc.getElementById(id)!;
            expect(discovered.some(candidate => candidate.element === el || el.contains(candidate.element)), `${scope}:${includeSidebar}:${id}`).toBe(false);
            expect(core.resolve(el.firstChild ?? el), `${scope}:${includeSidebar}:hover:${id}`).toBeNull();
        }
        expect(sources.join('\n')).not.toMatch(
            /Behnam|@OrganicGPT|Francisco|@raise_my_nuts|Al Jazeera|AL JAZEERA|Translate post|Show original|Grok|Premium|Relevant people|What's happening|New to X|Terms of Service|Legacy Name|Eli Gaultney|Magpie Router|See all replies/u,
        );

        // 焦贴正文、回复正文、文章内嵌 aside 说明、以及新版 line-clamp-3 / 旧版 line-clamp-4 用户简介均保持可译
        for (const id of ['focal-body', 'en-mention-reply', 'article-aside-note', 'sidebar-bio-v3', 'sidebar-bio-v4']) {
            const el = doc.getElementById(id)!;
            expect(discovered.some(candidate => candidate.element === el || el.contains(candidate.element)), `${scope}:${includeSidebar}:readable:${id}`).toBe(true);
            const firstReadable = el.firstChild?.nodeType === 3 && el.firstChild.textContent?.trim()
                ? el.firstChild
                : el.firstElementChild?.firstChild ?? el;
            const resolved = core.resolve(firstReadable);
            expect(resolved && (resolved.element === el || el.contains(resolved.element)), `${scope}:${includeSidebar}:hover-readable:${id}`).toBe(true);
        }

        // 英文回复仅提取除 @OrganicGPT 之外的正文，译文仍保留完整 @OrganicGPT 提及
        const enReply = doc.getElementById('en-mention-reply')!;
        const snapshot = createTranslationSourceSnapshot(enReply, core.shouldStayOriginal);
        expect(snapshot.slots.map(slot => slot.source)).toEqual(['Honestly, agy has come a long way and works great for daily workflows.']);
        const rendered = applyTranslationsToSnapshot(snapshot, ['说实话，agy 进步很大，日常工作流很好用。']);
        expect(rendered).toContain('@OrganicGPT');
        expect(rendered).toContain('说实话，agy 进步很大，日常工作流很好用。');

        // 简介中的 @OpenAI 保持原文而简介其余内容可译
        const bioV4 = doc.getElementById('sidebar-bio-v4')!;
        const bioSnapshot = createTranslationSourceSnapshot(bioV4, core.shouldStayOriginal);
        expect(bioSnapshot.slots.map(slot => slot.source).join(' ')).toBe('Codex & ChatGPT');

        // Francisco 含小写 gemini 的中文推文与含 human driven 的中文回复在 zh-Hans 下跳过，en 下保留翻译
        for (const zhId of ['zh-gemini-reply', 'zh-human-driven-reply']) {
            const zhSource = extractTranslationText(doc.getElementById(zhId)!, core.shouldStayOriginal);
            expect(shouldSkipTranslationForTarget(zhSource, 'zh-Hans', ['zh-Hans']), zhId).toBe(true);
            expect(shouldSkipTranslationForTarget(zhSource, 'en', ['en']), zhId).toBe(false);
        }
    });

    it('覆盖头像 alt 佐证、无链接句柄、查询参数、自有译文跳过、扫描上限、保留路由、正文近邻反例与非 X 域名边界', () => {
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
                    <a id="prose-wrapping-anchor" href="/wrap_user"><div dir="auto" class="whitespace-pre-wrap">Wrapped body</div></a>
                    <span>@wrap_user</span>
                </div>
                <div class="owned-wrap" data-fr-translation-owned="true">
                    <a id="inside-owned" href="/owned_user"><span>@owned_user</span></a>
                </div>
                <a id="reserved-route" href="/explore"><span>Explore</span></a>
                <a id="non-profile" href="https://example.test/magpie"><span>External</span></a>
                <a id="empty-anchor" href="/empty_user">   </a>
                <a id="long-author" href="/long_author_user">${'A'.repeat(68)}</a>
                <span>@long_author_user</span>
                <a id="long-status" data-base-ui-tooltip-trigger="" href="/OrganicGPT/status/1">A very long non-metadata status description exceeding forty eight characters easily</a>
                <a id="untriggered-status" href="/OrganicGPT/status/2">39分钟</a>
                <a id="unpaired-profile" href="/solo_user">Solo Readable Label</a>
                <div id="deep-scan-root">
                    <a id="budget-name" href="/budget_user">Budget User</a>
                    <div id="noise-box">${'<span>x</span>'.repeat(110)}</div>
                    <span>@budget_user</span>
                </div>
                <div id="deep-text-root">
                    <a id="long-text-anchor" href="/long_user">${'<span>a</span>'.repeat(70)}</a>
                </div>
                <div dir="auto" class="whitespace-pre-wrap"><a id="prose-non-mention" href="/OrganicGPT">Behnam docs</a></div>
                <div id="prose-body-next-to-handle" dir="auto" class="whitespace-pre-wrap">Short body</div><span>@other_user</span>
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
                    <div dir="auto" class="whitespace-pre-wrap"><span>@skip_user</span></div>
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
            <div data-testid="sidebarColumn">
                <section><span id="classic-sidebar-item">Who to follow</span></section>
                <div data-testid="UserDescription" id="classic-sidebar-bio">Building open developer tools.</div>
            </div>
        `);

        expect(classifyXProtectedChromeElement(doc.getElementById('avatar-name')!)).toBe('author');
        expect(classifyXProtectedChromeElement(doc.getElementById('leaf-name')!)).toBe('author');
        expect(classifyXProtectedChromeElement(doc.getElementById('owned-child-anchor')!)).toBe('author');
        expect(classifyXProtectedChromeElement(doc.getElementById('skip-owned-a')!)).toBe('author');
        expect(classifyXProtectedChromeElement(doc.getElementById('classic-sidebar-item')!)).toBe('sidebar');
        expect(classifyXProtectedChromeElement(doc.getElementById('classic-sidebar-bio')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('trailing-anchor')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('prose-wrapping-anchor')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('prose-body-next-to-handle')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('inside-owned')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('reserved-route')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('non-profile')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('empty-anchor')!)).toBeNull();
        expect(classifyXProtectedChromeElement(doc.getElementById('long-author')!)).toBeNull();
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

    it('纯 @提及、多 @提及与 @提及加表情/数字/链接在候选有效性中一律跳过，且语言识别保持 unknown 不误放行非链接片段', () => {
        for (const text of [
            '@geoqiao',
            '@geoqiao @OrganicGPT',
            '@geoqiao @OrganicGPT @elonmusk',
            '@geoqiao, @OrganicGPT',
            '@geoqiao 👍',
            '@geoqiao +1',
            '@geoqiao https://t.co/abc123',
            '@alice@mastodon.social @bob.eth',
        ]) {
            expect(isMeaningfulTranslationText(text), text).toBe(false);
            expect(identifyTextLanguage(text).status, text).toBe('unknown');
            expect(shouldSkipTranslationForTarget(text, 'zh-Hans'), text).toBe(false);
            expect(shouldSkipTranslationForTarget(text, 'en'), text).toBe(false);
        }
        expect(isMeaningfulTranslationText('@geoqiao Thanks!')).toBe(true);
        expect(isMeaningfulTranslationText('@geoqiao 好的')).toBe(true);
        expect(shouldSkipTranslationForTarget('@geoqiao Thanks!', 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget('@geoqiao 好的', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('@geoqiao 哈哈', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('@geoqiao 好的', 'en')).toBe(false);
    });

    it('memoizes classification per synchronous DOM read cache batch and stays fresh across mutations', async () => {
        const {createSynchronousDomReadCache, withSynchronousDomReadCache} = await import('@/src/core/translation/dom');
        const doc = makeDoc('<div class="x-middot-group"><a id="meta" href="/alice/status/123">3小时</a></div>');
        const meta = doc.getElementById('meta')!;
        const closestSpy = vi.spyOn(meta, 'closest');
        withSynchronousDomReadCache(createSynchronousDomReadCache(), () => {
            expect(classifyXProtectedChromeElement(meta)).toBe('metadata');
            const calls = closestSpy.mock.calls.length;
            expect(classifyXProtectedChromeElement(meta)).toBe('metadata');
            expect(closestSpy.mock.calls.length).toBe(calls);
        });
        meta.textContent = '普通正文';
        withSynchronousDomReadCache(createSynchronousDomReadCache(), () => {
            expect(classifyXProtectedChromeElement(meta)).toBeNull();
        });
        closestSpy.mockRestore();
    });
});
