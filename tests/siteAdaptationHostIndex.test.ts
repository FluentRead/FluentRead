import {describe, expect, it, vi} from 'vitest';
import {builtinProtectedRuleIds, builtinSiteRulePack, createBuiltinSiteRuleIndex} from '@/src/core/site-adaptation/catalog';
import {
    compileSiteRule,
    composeSiteAdapters,
    createComposedSiteRuleIndex,
    getSiteRuleObservedAttributes,
} from '@/src/core/site-adaptation/compiler';
import {HostnameSuffixIndex, matchesRulePath, normalizeRuleHost} from '@/src/core/site-adaptation/hostIndex';
import {normalizeSiteAdaptationSettings} from '@/src/core/site-adaptation/schema';
import {createSiteAdaptationSession} from '@/src/core/site-adaptation/session';
import type {SiteRule, SiteRulePack} from '@/src/core/site-adaptation/types';

function makeRule(overrides: Partial<SiteRule> & {id: string; hosts: string[]}): SiteRule {
    const {hosts, id, ...rest} = overrides;
    return {
        id,
        name: id,
        match: {hosts},
        ...rest,
    };
}

describe('HostnameSuffixIndex & lazy site-adaptation compiler', () => {
    it('normalizes hosts and matches wildcard path patterns without constructing user regexes', () => {
        expect(normalizeRuleHost('  Docs.GitHub.COM.. ')).toBe('docs.github.com');
        expect(matchesRulePath('/articles/2026/intro', '/articles/2026/intro')).toBe(true);
        expect(matchesRulePath('/articles/2026/intro', '/articles/2026/other')).toBe(false);
        expect(matchesRulePath('/articles/2026/intro', '/articles/*/intro')).toBe(true);
        expect(matchesRulePath('/articles/2026/sub/intro', '/articles/*/sub/*')).toBe(true);
        expect(matchesRulePath('/articles/2026/intro', '/articles/*/missing/*')).toBe(false);
        expect(matchesRulePath('/articles/2026/intro', '/other/*')).toBe(false);
        expect(matchesRulePath('/ab', '/a*b*c')).toBe(false);
        expect(matchesRulePath('/a', '/a*a')).toBe(false);
    });

    it('indexes exact and wildcard suffixes in O(labels), deduplicates rules, sorts by priority, and compiles lazily', () => {
        const pack: SiteRulePack = {
            version: 1,
            rules: [
                makeRule({id: 'low', hosts: ['*.example.com', 'docs.example.com'], priority: 1, match: {hosts: ['*.example.com', 'docs.example.com'], paths: ['/guide/*'], excludePaths: ['/guide/private/*']}}),
                makeRule({id: 'high', hosts: ['docs.example.com'], priority: 10}),
                makeRule({id: 'empty-host', hosts: ['   ', '*.']}),
                makeRule({id: 'other', hosts: ['other.test']}),
            ],
        };
        const compilerSpy = vi.fn((entry: {pack: SiteRulePack; rule: SiteRule}) => compileSiteRule(entry.pack, entry.rule));
        const index = new HostnameSuffixIndex(
            pack.rules.map((rule, order) => ({order, rule, pack, isBuiltin: false})),
            compilerSpy,
        );

        expect(index.size).toBe(4);
        expect(index.hostBucketCount).toBe(3);
        expect(index.getCompiledCount()).toBe(0);

        // Non-HTTP(S) and empty hostnames return empty without compiling.
        expect(index.matchEntries(new URL('file:///tmp/index.html'))).toEqual([]);
        expect(index.matchEntries({protocol: 'https:', hostname: '', pathname: '/'} as URL)).toEqual([]);
        expect(index.matchEntries(new URL('https://unmatched.invalid/'))).toEqual([]);
        expect(index.getCompiledCount()).toBe(0);

        // Apex matches *.example.com (100% consistent with declarative.ts matchesHost).
        expect(index.matchRuleIds(new URL('https://example.com/guide/start'))).toEqual(['low']);
        // Exclude path blocks low rule.
        expect(index.matchRuleIds(new URL('https://docs.example.com/guide/private/secret'))).toEqual(['high']);
        // Path mismatch blocks low rule.
        expect(index.matchRuleIds(new URL('https://docs.example.com/blog/post'))).toEqual(['high']);
        // Exact + wildcard duplicate on same rule returns each rule once; matchAdapters sorts by priority desc.
        const matched = index.matchAdapters(new URL('https://docs.example.com/guide/start'));
        expect(matched.map((adapter) => adapter.id)).toEqual(['high', 'low']);
        expect(index.getCompiledCount()).toBe(2);
        expect(compilerSpy).toHaveBeenCalledTimes(2);

        // Repeat query reuses compiled cache without recompiling.
        const matchedAgain = index.matchAdapters(new URL('https://docs.example.com/guide/next'));
        expect(matchedAgain[0]).toBe(matched[0]);
        expect(compilerSpy).toHaveBeenCalledTimes(2);

        // Deep subdomain matches *.example.com.
        expect(index.matchRuleIds(new URL('https://a.b.example.com/guide/deep'))).toEqual(['low']);

        // Tie priority keeps declaration order.
        const tiePack: SiteRulePack = {
            version: 1,
            rules: [
                makeRule({id: 'first', hosts: ['tie.test']}),
                makeRule({id: 'second', hosts: ['tie.test']}),
            ],
        };
        const tieIndex = createComposedSiteRuleIndex(tiePack, normalizeSiteAdaptationSettings({}));
        expect(tieIndex.matchAdapters(new URL('https://tie.test/')).map((a) => a.id)).toEqual(['first', 'second']);

        index.clearCompiledCache();
        expect(index.getCompiledCount()).toBe(0);
    });

    it('keeps 100% compatibility with all 213 built-in rules, built-in decorators, and scales cleanly to 2,000 rules', () => {
        expect(builtinSiteRulePack.rules.length).toBeGreaterThanOrEqual(213);
        expect(builtinProtectedRuleIds.has('x')).toBe(true);
        expect(builtinProtectedRuleIds.has('github')).toBe(true);

        const builtinIndex = createBuiltinSiteRuleIndex((entry) => compileSiteRule(entry.pack, entry.rule));
        expect(builtinIndex.size).toBe(builtinSiteRulePack.rules.length);

        const settings = normalizeSiteAdaptationSettings({});
        const composedIndex = createComposedSiteRuleIndex(builtinSiteRulePack, settings);
        const allComposed = composeSiteAdapters(builtinSiteRulePack, settings);

        const probeUrls = [
            new URL('https://x.com/user/status/123'),
            new URL('https://www.bbc.com/news/articles/c12345'),
            new URL('https://mastodon.social/@alice/123'),
            new URL('https://man7.org/linux/man-pages/man1/ls.1.html'),
            new URL('https://www.facebook.com/page/posts/123'),
            new URL('https://github.com/FluentRead/FluentRead/issues/1'),
            new URL('https://news.kagi.com/world/latest'),
            new URL('https://nonexistent.invalid/page'),
        ];

        for (const url of probeUrls) {
            const expectedIds = allComposed.filter((adapter) => adapter.matches(url)).map((adapter) => adapter.id);
            expect(composedIndex.matchRuleIds(url), url.href).toEqual(expectedIds);
        }

        // Built-in decorators apply lazily on match and are revoked on custom override or disable.
        const man7 = composedIndex.matchAdapters(new URL('https://man7.org/linux/man-pages/man1/ls.1.html'))
            .find((adapter) => adapter.id === 'man7');
        expect(man7?.preformattedProse).toBe('manpage');

        const mastodon = composedIndex.matchAdapters(new URL('https://mastodon.social/@alice/123'))
            .find((adapter) => adapter.id === 'mastodon');
        expect(typeof mastodon?.discoverApplicationShellTargets).toBe('function');

        const customOverrideIndex = createComposedSiteRuleIndex(builtinSiteRulePack, normalizeSiteAdaptationSettings({
            custom: {version: 1, rules: [makeRule({id: 'man7', hosts: ['man7.org']})]},
        }));
        const overriddenMan7 = customOverrideIndex.matchAdapters(new URL('https://man7.org/linux/man-pages/man1/ls.1.html'))
            .find((adapter) => adapter.id === 'man7');
        expect(overriddenMan7?.preformattedProse).toBeUndefined();

        const disabledIndex = createComposedSiteRuleIndex(builtinSiteRulePack, normalizeSiteAdaptationSettings({enabled: false}));
        expect(disabledIndex.size).toBe(0);

        // 2,000-rule synthetic scale test: only the matched rule is compiled lazily.
        const syntheticRules: SiteRule[] = Array.from({length: 2000}, (_, i) => makeRule({
            id: `site-${i}`,
            hosts: i % 2 === 0 ? [`site-${i}.example.org`] : [`*.team-${i}.example.net`],
        }));
        const syntheticIndex = createComposedSiteRuleIndex(
            {version: 1, rules: syntheticRules},
            normalizeSiteAdaptationSettings({}),
        );
        expect(syntheticIndex.size).toBe(2000);
        expect(syntheticIndex.getCompiledCount()).toBe(0);
        const hit = syntheticIndex.matchAdapters(new URL('https://app.team-1999.example.net/dashboard'));
        expect(hit.map((adapter) => adapter.id)).toEqual(['site-1999']);
        expect(syntheticIndex.getCompiledCount()).toBe(1);
    });

    it('converges attributeFilter safely for non-relational state pseudos while keeping :checked and :has(...) strictly conservative', () => {
        expect(getSiteRuleObservedAttributes({
            protect: ['button:disabled', 'details:open', 'input:required', 'textarea:read-only', 'input:placeholder-shown', 'a:any-link', ':lang(en)', ':dir(rtl)'],
            exclude: [':is([data-state="hidden"]):not([aria-hidden="true"])'],
        })).toEqual(expect.arrayContaining([
            'id', 'class', 'disabled', 'open', 'required',
            'readonly', 'contenteditable', 'placeholder', 'value', 'href', 'lang', 'dir',
            'data-state', 'aria-hidden',
        ]));

        // Live-property :checked and reverse-relational :has(...) MUST degrade conservatively to null.
        expect(getSiteRuleObservedAttributes({protect: ['input:checked']})).toBeNull();
        expect(getSiteRuleObservedAttributes({protect: ['article:has([data-ad="1"])']})).toBeNull();
        expect(getSiteRuleObservedAttributes({content: [{css: ['div:has(> .badge) p']}]})).toBeNull();

        // Escapes, comments, malformed brackets, and unknown pseudos remain conservative (null).
        expect(getSiteRuleObservedAttributes({protect: ['div\\:escaped']})).toBeNull();
        expect(getSiteRuleObservedAttributes({protect: ['/* comment */ div']})).toBeNull();
        expect(getSiteRuleObservedAttributes({protect: ['div[invalid']})).toBeNull();
        expect(getSiteRuleObservedAttributes({protect: ['div]']})).toBeNull();
        expect(getSiteRuleObservedAttributes({protect: ['div::before']})).toBeNull();
        expect(getSiteRuleObservedAttributes({protect: ['div:hover']})).toBeNull();
    });

    it('exposes O(labels) matchAdapters on SiteAdaptationSession before and after update', () => {
        const pack: SiteRulePack = {
            version: 1,
            rules: [makeRule({id: 'docs', hosts: ['docs.example.test'], match: {hosts: ['docs.example.test'], paths: ['/api/*']}})],
        };
        const session = createSiteAdaptationSession(pack, {apply: vi.fn(), invalidate: vi.fn()});
        expect(session.matchAdapters(new URL('https://docs.example.test/api/v1'))).toEqual([]);
        expect(session.routeChanged(new URL('https://docs.example.test/api/v1'))).toBe(false);

        session.update(undefined);
        expect(session.matchAdapters(new URL('https://docs.example.test/api/v1')).map((a) => a.id)).toEqual(['docs']);
        expect(session.matchAdapters(new URL('https://docs.example.test/home'))).toEqual([]);
    });

    it('reuses cached prebuilt trie for default frozen builtin pack while keeping per-index compiled caches isolated', () => {
        const defaults = normalizeSiteAdaptationSettings(undefined);
        const first = createComposedSiteRuleIndex(builtinSiteRulePack, defaults);
        const second = createComposedSiteRuleIndex(builtinSiteRulePack, defaults);
        expect(first.size).toBe(builtinSiteRulePack.rules.length);
        expect(second.size).toBe(builtinSiteRulePack.rules.length);
        expect(first.hostBucketCount).toBe(second.hostBucketCount);
        const targetUrl = new URL('https://x.com/home');
        expect(first.matchAdapters(targetUrl).length).toBeGreaterThan(0);
        expect(first.getCompiledCount()).toBeGreaterThan(0);
        expect(second.getCompiledCount()).toBe(0);
        first.clearCompiledCache();
        expect(first.getCompiledCount()).toBe(0);
        expect(second.matchAdapters(targetUrl).length).toBeGreaterThan(0);
        expect(second.getCompiledCount()).toBeGreaterThan(0);
    });
});
