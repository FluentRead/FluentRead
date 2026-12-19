import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    composeSiteAdapters,
    composeSiteAdaptersForUrl,
    createComposedSiteRuleIndex,
    resolveSiteRule,
    resolveSiteRuleOverride,
} from '@/src/core/site-adaptation/compiler';
import {normalizeSelectorPatch, upsertSelectorPatchRule} from '@/src/core/site-adaptation/customPatchRule';
import {isBuiltinInheritingRule} from '@/src/core/site-adaptation/ruleOverride';
import {normalizeSiteAdaptationSettings, validateSelectors} from '@/src/core/site-adaptation/schema';
import {
    composeSelectorPatches,
    hasSelectorPatch,
    isSelectorPatchEntry,
    isValidSelectorSyntax,
    mergeContentRules,
    mergeSelectorList,
    parseSelectorPatch,
    patchRecipe,
    recipeHasSelectorPatch,
    stripSelectorPatchPrefix,
} from '@/src/core/site-adaptation/selectorPatch';
import {createSubscriptionRegistry, mergeSubscriptionRulePacks} from '@/src/core/site-adaptation/subscriptions';
import type {SiteAdaptationSettings, SiteRule, SiteRulePack} from '@/src/core/site-adaptation/types';

function makeRule(id: string, host: string, extra: Partial<SiteRule> = {}): SiteRule {
    return {
        id,
        name: `Rule ${id}`,
        match: {hosts: [host]},
        ...extra,
    };
}

function makePack(rules: SiteRule[], profiles?: SiteRulePack['profiles']): SiteRulePack {
    return profiles ? {version: 1, profiles, rules} : {version: 1, rules};
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('selectorPatch pure differential operations', () => {
    it('detects and strips +/- patch prefixes cleanly', () => {
        expect(isSelectorPatchEntry('+ .body')).toBe(true);
        expect(isSelectorPatchEntry('  - .ad')).toBe(true);
        expect(isSelectorPatchEntry('.plain')).toBe(false);
        expect(hasSelectorPatch(['.a', '- .b'])).toBe(true);
        expect(hasSelectorPatch(['.a', '.b'])).toBe(false);
        expect(hasSelectorPatch(undefined)).toBe(false);
        expect(stripSelectorPatchPrefix('  + .body  ')).toBe('.body');
        expect(stripSelectorPatchPrefix('- .ad')).toBe('.ad');
        expect(stripSelectorPatchPrefix('  .plain  ')).toBe('.plain');
    });

    it('validates CSS selector syntax structurally and via CSS.supports when available', () => {
        expect(isValidSelectorSyntax('article > p.lead[data-x="a,b"]')).toBe(true);
        expect(isValidSelectorSyntax("a[title='x(y)'], div:not(.skip)")).toBe(true);
        expect(isValidSelectorSyntax('.foo\\:bar')).toBe(true);
        // Invalid syntax cases
        expect(isValidSelectorSyntax('')).toBe(false);
        expect(isValidSelectorSyntax('.a { color: red }')).toBe(false);
        expect(isValidSelectorSyntax('.a\u0000')).toBe(false);
        expect(isValidSelectorSyntax('.a\\')).toBe(false);
        expect(isValidSelectorSyntax('[attr="unclosed]')).toBe(false);
        expect(isValidSelectorSyntax('div:not(.a')).toBe(false);
        expect(isValidSelectorSyntax('div:not(.a])')).toBe(false);
        expect(isValidSelectorSyntax('.a, ')).toBe(false);
        expect(isValidSelectorSyntax('> .a')).toBe(false);
        expect(isValidSelectorSyntax('.a >')).toBe(false);

        const supports = vi.fn((condition: string) => condition === 'selector(.ok)');
        vi.stubGlobal('CSS', {supports});
        expect(isValidSelectorSyntax('.ok')).toBe(true);
        expect(isValidSelectorSyntax('.bad')).toBe(false);
        expect(supports).toHaveBeenCalledWith('selector(.ok)');
        expect(supports).toHaveBeenCalledWith('selector(.bad)');
    });

    it('parses stateful +/- entries, skips empty/invalid adds, and keeps removals exact', () => {
        const ops = parseSelectorPatch([
            '.implicit-add',
            '+ .added',
            '- .removed',
            '.also-removed',
            '+ ',
            '- ',
            '+ div >',
            '+ .valid-after-bad',
        ]);
        expect(ops).toEqual([
            {action: 'add', selector: '.implicit-add'},
            {action: 'add', selector: '.added'},
            {action: 'remove', selector: '.removed'},
            {action: 'remove', selector: '.also-removed'},
            {action: 'add', selector: '.valid-after-bad'},
        ]);
    });

    it('merges selector lists in inherit, full-replace, and differential patch modes', () => {
        expect(mergeSelectorList(['.a', '.a', '.b'], undefined)).toEqual(['.a', '.b']);
        expect(mergeSelectorList(undefined, undefined)).toEqual([]);
        expect(mergeSelectorList(['.a', '.b'], ['.c', '.c'])).toEqual(['.c']);
        expect(mergeSelectorList(['.a', '.b'], ['+ .c', '- .a', '+ .b', '+ > bad'])).toEqual(['.b', '.c']);
        expect(mergeSelectorList(undefined, ['+ .x', '- .x', '+ .y'])).toEqual(['.y']);
    });

    it('composes multiple selector patch lists keeping only final action per selector', () => {
        expect(composeSelectorPatches(['+ .a', '- .b'], ['- .a', '+ .b', '+ .c', '+ .bad >'])).toEqual([
            '- .a',
            '+ .b',
            '+ .c',
        ]);
    });

    it('merges content rules in inherit, full-replace, and differential patch modes', () => {
        const base = [
            {css: ['.body p', '.old'], resolve: 'closest' as const, atomic: false},
            {css: ['.solo']},
        ];
        expect(mergeContentRules(base, undefined)).toEqual(base);
        expect(mergeContentRules(undefined, undefined)).toEqual([]);
        expect(mergeContentRules(base, [{css: ['.replaced']}])).toEqual([{css: ['.replaced']}]);

        const patched = mergeContentRules(base, [
            {css: ['- .old', '- .solo', '+ .body p', '+ .extra', '+ .extra', '+ .temp', '- .temp'], splitOnBr: true, key: 'k'},
            {css: ['- .nonexistent']},
        ]);
        expect(patched).toEqual([
            {css: ['.body p'], resolve: 'closest', atomic: false},
            {css: ['.extra'], splitOnBr: true, key: 'k'},
        ]);
    });

    it('detects recipe patches and patches full recipes across all fields', () => {
        expect(recipeHasSelectorPatch(undefined)).toBe(false);
        expect(recipeHasSelectorPatch({protect: ['.a']})).toBe(false);
        expect(recipeHasSelectorPatch({exclude: ['- .a']})).toBe(true);
        expect(recipeHasSelectorPatch({content: [{css: ['+ .a']}]})).toBe(true);

        const patched = patchRecipe(
            {mode: 'focus', content: [{css: ['.main']}], protect: ['.code'], exclude: ['.ad']},
            {content: [{css: ['+ .article']}], exclude: ['- .ad', '+ .promo']},
        );
        expect(patched.mode).toBe('focus');
        expect(patched.content).toEqual([{css: ['.main']}, {css: ['.article']}]);
        expect(patched.protect).toEqual(['.code']);
        expect(patched.exclude).toEqual(['.promo']);
        expect(patched.omit).toEqual([]);
    });
});

describe('ruleOverride, compiler, subscriptions, and schema integration', () => {
    it('patches builtin rules without freezing upstream updates and preserves builtin decorators', () => {
        const builtinV1 = makePack([
            makeRule('mastodon', 'mastodon.social', {
                mode: 'focus',
                content: [{css: ['.status__content p']}],
                exclude: ['.ad'],
                protect: ['.handle'],
            }),
            makeRule('other', 'other.example.com', {exclude: ['.skip']}),
        ]);
        const builtinV2 = makePack([
            makeRule('mastodon', 'mastodon.social', {
                mode: 'focus',
                content: [{css: ['.status__content p', '.status__poll']}],
                exclude: ['.ad', '.upstream-new-exclude'],
                protect: ['.handle'],
            }),
        ]);

        const customPatchRule = makeRule('mastodon', 'mastodon.social', {
            content: [{css: ['+ .custom-note']}],
            exclude: ['- .ad', '+ .my-mute'],
        });
        const settings: SiteAdaptationSettings = {
            enabled: true,
            disabledRuleIds: [],
            custom: makePack([customPatchRule]),
        };

        const resolvedV2 = resolveSiteRuleOverride(
            settings.custom,
            customPatchRule,
            (id) => id === 'mastodon' ? {pack: builtinV2, rule: builtinV2.rules[0]!, isBuiltin: true} : undefined,
        );
        expect(isBuiltinInheritingRule(resolvedV2)).toBe(true);
        expect(resolvedV2.exclude).toEqual(['.upstream-new-exclude', '.my-mute']);
        expect(resolvedV2.protect).toEqual(['.handle']);
        expect(resolvedV2.content).toEqual([
            {css: ['.status__content p', '.status__poll']},
            {css: ['.custom-note']},
        ]);

        // Both full-index and URL-scoped composition preserve mastodon decorator on patched rule
        const url = new URL('https://mastodon.social/@user/1');
        const adaptersFull = composeSiteAdapters(builtinV1, settings);
        const adaptersUrl = composeSiteAdaptersForUrl(builtinV2, settings, url);
        expect(adaptersFull[0]!.discoverApplicationShellTargets).toBeTypeOf('function');
        expect(adaptersUrl[0]!.discoverApplicationShellTargets).toBeTypeOf('function');

        const {document} = parseHTML('<div class="upstream-new-exclude">x</div><div class="ad">y</div><div class="my-mute">z</div>');
        const adapterV2 = adaptersUrl[0]!;
        const ctx = {url, scope: 'content' as const};
        expect(adapterV2.decide(document.querySelector('.upstream-new-exclude')!, ctx)?.kind).toBe('prune-subtree');
        expect(adapterV2.decide(document.querySelector('.my-mute')!, ctx)?.kind).toBe('prune-subtree');
        expect(adapterV2.decide(document.querySelector('.ad')!, ctx)?.kind).not.toBe('prune-subtree');

        // Non-patch custom rule still replaces builtin completely and strips builtin decorator
        const fullReplaceSettings: SiteAdaptationSettings = {
            enabled: true,
            disabledRuleIds: [],
            custom: makePack([makeRule('mastodon', 'mastodon.social', {exclude: ['.only-custom']})]),
        };
        expect(composeSiteAdapters(builtinV1, fullReplaceSettings)[0]!.discoverApplicationShellTargets).toBeUndefined();
        expect(composeSiteAdaptersForUrl(builtinV1, fullReplaceSettings, url)[0]!.discoverApplicationShellTargets).toBeUndefined();
    });

    it('falls back from focus to augment if patch empties all content rules and handles profile patches', () => {
        const basePack = makePack([
            makeRule('focus-site', 'focus.example.com', {mode: 'focus', content: [{css: ['.only']}]}),
        ]);
        const customPack = makePack(
            [makeRule('focus-site', 'focus.example.com', {profile: 'patchProf'})],
            {patchProf: {content: [{css: ['- .only']}]}},
        );
        const resolved = resolveSiteRuleOverride(
            customPack,
            customPack.rules[0]!,
            () => ({pack: basePack, rule: basePack.rules[0]!, isBuiltin: false}),
        );
        expect(resolved.mode).toBe('augment');
        expect(resolved.content).toBeUndefined();
        expect(isBuiltinInheritingRule(resolved)).toBe(false);

        // Standalone patch with no matching base rule still resolves cleanly
        const orphan = resolveSiteRuleOverride(
            makePack([makeRule('new-id', 'new.example.com', {exclude: ['+ .ads']})]),
            makeRule('new-id', 'new.example.com', {exclude: ['+ .ads']}),
            () => undefined,
        );
        expect(orphan.exclude).toEqual(['.ads']);
        expect(orphan.mode).toBe('augment');

        // resolveSiteRule deduplicates content items across rule and profile
        const dedupPack = makePack(
            [makeRule('r', 'a.test', {profile: 'p', content: [{css: ['.a']}, {css: ['.a']}]})],
            {p: {content: [{css: ['.a']}, {css: ['.b']}], protect: ['.x']}},
        );
        expect(resolveSiteRule(dedupPack, dedupPack.rules[0]!).content).toEqual([{css: ['.a']}, {css: ['.b']}]);

        // createComposedSiteRuleIndex with disabled rules skips them cleanly
        const index = createComposedSiteRuleIndex(basePack, {
            enabled: true,
            disabledRuleIds: ['focus-site'],
            custom: customPack,
        });
        expect(index.getEntries()).toEqual([]);
    });

    it('merges differential selector patches across subscription tiers and validates prefixed selectors in schema', () => {
        const merged = mergeSubscriptionRulePacks({
            registry: createSubscriptionRegistry(),
            builtinPack: makePack(
                [makeRule('news', 'news.example.com', {profile: 'base', exclude: ['.banner']})],
                {base: {protect: ['.byline']}},
            ),
            userPack: makePack([makeRule('news', 'news.example.com', {exclude: ['- .banner', '+ .sidebar']})]),
        });
        expect(merged.rules[0]!.protect).toEqual(['.byline']);
        expect(merged.rules[0]!.exclude).toEqual(['.sidebar']);

        const {document} = parseHTML('<div></div>');
        const packWithPatches = makePack([
            makeRule('p', 'example.com', {
                exclude: ['+ .valid', '- .also-valid'],
                content: [{css: ['+ .ok']}],
            }),
        ]);
        expect(validateSelectors(packWithPatches, document)).toEqual([]);
    });
});

describe('customPatchRule upsertSelectorPatchRule', () => {
    const builtin = makePack([
        makeRule('docs', 'docs.example.com', {
            match: {hosts: ['docs.example.com'], paths: ['/guide/*']},
            exclude: ['.toc'],
        }),
    ]);

    it('normalizes patches and upserts against matching builtin rule or creates host rule', () => {
        expect(normalizeSelectorPatch({exclude: ['+ ', '+ > invalid'], content: ['+ .ok']})).toEqual({
            content: ['+ .ok'],
        });

        const baseSettings = normalizeSiteAdaptationSettings({});
        // Empty patch returns same settings reference
        expect(upsertSelectorPatchRule(baseSettings, builtin, new URL('https://docs.example.com/guide/intro'), {})).toBe(baseSettings);

        // Matching builtin rule creates differential override with same rule id
        const step1 = upsertSelectorPatchRule(
            baseSettings,
            builtin,
            new URL('https://docs.example.com/guide/intro'),
            {content: ['+ .callout'], exclude: ['+ .promo']},
        );
        expect(step1.custom.rules).toHaveLength(1);
        expect(step1.custom.rules[0]!.id).toBe('docs');
        expect(step1.custom.rules[0]!.content).toEqual([{css: ['+ .callout']}]);
        expect(step1.custom.rules[0]!.exclude).toEqual(['+ .promo']);

        // Subsequent patch merges into existing patch rule cleanly
        const step2 = upsertSelectorPatchRule(
            step1,
            builtin,
            new URL('https://docs.example.com/guide/intro'),
            {content: ['- .callout', '+ .summary'], exclude: ['- .promo', '+ .ads']},
        );
        expect(step2.custom.rules).toHaveLength(1);
        expect(step2.custom.rules[0]!.content).toEqual([{css: ['- .callout', '+ .summary']}]);
        expect(step2.custom.rules[0]!.exclude).toEqual(['- .promo', '+ .ads']);

        // No builtin rule match creates user-patch-<host> rule
        const step3 = upsertSelectorPatchRule(
            step2,
            builtin,
            new URL('https://blog.example.org/post/1'),
            {exclude: ['+ .cookie']},
        );
        expect(step3.custom.rules.map((r) => r.id)).toEqual(['docs', 'user-patch-blog.example.org']);

        // Invalid hostname (e.g. IPv6 with brackets or empty) returns original settings
        expect(upsertSelectorPatchRule(baseSettings, builtin, new URL('http://[::1]/'), {exclude: ['+ .a']})).toBe(baseSettings);
    });

    it('applies patches onto existing full-replace custom rules and preserves non-plain content rules', () => {
        const fullReplaceSettings: SiteAdaptationSettings = {
            enabled: true,
            disabledRuleIds: [],
            custom: makePack([
                makeRule('docs', 'docs.example.com', {
                    content: [{css: ['.existing']}],
                    exclude: ['.old-exclude'],
                }),
            ]),
        };
        const updated = upsertSelectorPatchRule(
            fullReplaceSettings,
            builtin,
            new URL('https://docs.example.com/guide/a'),
            {content: ['+ .new-body', '- .existing'], exclude: ['- .old-exclude', '+ .new-exclude']},
        );
        expect(updated.custom.rules[0]!.content).toEqual([{css: ['.new-body']}]);
        expect(updated.custom.rules[0]!.exclude).toEqual(['.new-exclude']);

        // Existing content rule with extra options + patch prefix keeps options and appends new patch item
        const withOptionContent: SiteAdaptationSettings = {
            enabled: true,
            disabledRuleIds: [],
            custom: makePack([
                makeRule('docs', 'docs.example.com', {
                    content: [{css: ['+ .a'], atomic: false}],
                }),
            ]),
        };
        const appended = upsertSelectorPatchRule(
            withOptionContent,
            builtin,
            new URL('https://docs.example.com/guide/a'),
            {content: ['+ .b']},
        );
        expect(appended.custom.rules[0]!.content).toEqual([{css: ['+ .a'], atomic: false}, {css: ['+ .b']}]);

        // Second patch on rule with non-plain + plain patch items preserves sibling rules and non-target content items
        const withSiblingRule: SiteAdaptationSettings = {
            ...appended,
            custom: makePack([makeRule('other', 'other.test', {exclude: ['.x']}), ...appended.custom.rules]),
        };
        const mergedSecond = upsertSelectorPatchRule(
            withSiblingRule,
            builtin,
            new URL('https://docs.example.com/guide/a'),
            {content: ['+ .c']},
        );
        expect(mergedSecond.custom.rules.map((r) => r.id)).toEqual(['other', 'docs']);
        expect(mergedSecond.custom.rules[1]!.content).toEqual([{css: ['+ .a'], atomic: false}, {css: ['+ .b', '+ .c']}]);

        // Schema failure (e.g. selector exceeding 1024 chars) leaves settings untouched
        const huge = `.${'a'.repeat(1025)}`;
        expect(upsertSelectorPatchRule(fullReplaceSettings, builtin, new URL('https://docs.example.com/guide/a'), {
            exclude: [`+ ${huge}`],
        })).toBe(fullReplaceSettings);
    });
});
