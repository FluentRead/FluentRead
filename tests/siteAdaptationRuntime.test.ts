import {beforeEach, describe, expect, it, vi} from 'vitest';

const effects = vi.hoisted(() => ({events: [] as string[], appliedIds: [] as string[][]}));
vi.mock('@/src/core/site-adaptation/catalog', () => ({builtinSiteRulePack: {version: 1, rules: [
    {id: 'docs', name: 'Docs', match: {hosts: ['example.test'], paths: ['/docs/*']}, content: [{css: ['p']}]},
    {id: 'blog', name: 'Blog', match: {hosts: ['other.test'], paths: ['/blog/*']}, content: [{css: ['article']}]},
]}}));
vi.mock('@/src/core/translation/current', () => ({
    setCurrentTranslationAdapters: (adapters: readonly {id: string}[]) => {
        effects.events.push('apply');
        effects.appliedIds.push(adapters.map((adapter) => adapter.id));
    },
    setCurrentTranslationExcludedSelectors: (selectors: unknown) => {
        const normalized = Array.isArray(selectors) ? selectors.map(String) : [];
        effects.events.push(`excluded:${normalized.join(',')}`);
        return normalized;
    },
    setCurrentTranslationSidebarRegions: (enabled: boolean) => effects.events.push(`sidebar:${enabled}`),
}));
vi.mock('@/src/core/translation/text', () => ({
    setMinimumTranslationTextLength: (value: unknown) => {
        const length = Math.min(100, Math.max(1, Math.round(Number(value) || 2)));
        effects.events.push(`min:${length}`);
        return length;
    },
}));
vi.mock('@/src/features/full-page-translation/public', () => ({restoreOriginalContent: () => effects.events.push('restore')}));
vi.mock('@/src/services/translation/client', () => ({cancelAllTranslations: () => effects.events.push('cancel')}));
vi.mock('@/src/services/translation/context', () => ({resetPageTranslationContextCache: () => effects.events.push('reset-context')}));

import {applyCoreTranslationPreferences, createContentSiteAdaptationRuntime} from '@/src/app/content/siteAdaptationRuntime';
import type {Config} from '@/src/core/config/model';

function preferences(overrides: Partial<Config>): Config {
    return overrides as Config;
}

beforeEach(() => { effects.events = []; effects.appliedIds = []; });

describe('content site adaptation composition', () => {
    it('initializes before content activation and clears old translations before publishing changes', () => {
        const session = createContentSiteAdaptationRuntime(undefined, new URL('https://example.test/docs/start'));
        expect(effects.events).toEqual(['apply']);
        expect(effects.appliedIds).toEqual([['docs']]);
        expect(session.routeChanged(new URL('https://example.test/docs/next'))).toBe(false);
        session.update({enabled: false});
        expect(effects.events).toEqual(['apply', 'restore', 'cancel', 'reset-context', 'apply']);
        expect(effects.appliedIds).toEqual([['docs'], []]);
        expect(session.routeChanged(new URL('https://example.test/settings'))).toBe(false);
    });

    it('publishes paragraph length, sidebar scope and excluded tags to the shared core, reporting only real changes', () => {
        expect(applyCoreTranslationPreferences(preferences({minTranslationTextLength: 4, sidebarTranslationEnabled: true, excludedTags: ['blockquote']}))).toBe(true);
        expect(effects.events).toEqual(['min:4', 'sidebar:true', 'excluded:blockquote']);
        effects.events = [];
        expect(applyCoreTranslationPreferences(preferences({minTranslationTextLength: 4, sidebarTranslationEnabled: true, excludedTags: ['blockquote']}))).toBe(false);
        expect(effects.events).toEqual(['min:4', 'sidebar:true', 'excluded:blockquote']);
        expect(applyCoreTranslationPreferences(preferences({minTranslationTextLength: 4, sidebarTranslationEnabled: true, excludedTags: ['.ad']}))).toBe(true);
        expect(applyCoreTranslationPreferences(preferences({minTranslationTextLength: 4, sidebarTranslationEnabled: true, excludedTags: ['blockquote', '.ad']}))).toBe(true);
        expect(applyCoreTranslationPreferences(preferences({minTranslationTextLength: 4}))).toBe(true);
        expect(applyCoreTranslationPreferences(preferences({minTranslationTextLength: 9}))).toBe(true);
    });

    it('restores on route boundary changes and delegates child-frame cleanup exactly once', () => {
        const session = createContentSiteAdaptationRuntime(undefined, new URL('https://example.test/docs/start'));
        expect(session.routeChanged(new URL('https://example.test/settings'))).toBe(true);
        expect(effects.events).toEqual(['apply', 'restore', 'cancel', 'reset-context', 'apply']);
        expect(effects.appliedIds).toEqual([['docs'], []]);
        effects.events = [];
        effects.appliedIds = [];
        const child = createContentSiteAdaptationRuntime(undefined, new URL('https://example.test/docs/start'), () => effects.events.push('suspend-frame'));
        child.update({enabled: false});
        expect(effects.events).toEqual(['apply', 'suspend-frame', 'apply']);
        expect(effects.appliedIds).toEqual([['docs'], []]);
    });

    it('uses the verified catalog with the same user override and disable precedence', () => {
        const root = new URL('https://example.test/');
        const library = {id: 'library', name: 'Library', match: {hosts: ['example.test'], paths: ['/library/*']}, content: [{css: ['p']}]};
        const session = createContentSiteAdaptationRuntime(undefined, new URL('/library/one', root), undefined, {
            revision: 101, minimumVersion: '0.0.42', pack: {version: 1, rules: [library]},
        });
        expect(session.routeChanged(new URL('/library/two', root))).toBe(false);
        expect(session.routeChanged(new URL('/docs/start', root))).toBe(true);
        session.update({custom: {version: 1, rules: [{...library, match: {...library.match, paths: ['/override/*']}}]}});
        expect(session.routeChanged(new URL('/library/three', root))).toBe(false);
        expect(session.routeChanged(new URL('/override/start', root))).toBe(true);
        session.update({disabledRuleIds: [library.id]});
        expect(session.routeChanged(new URL('/override/next', root))).toBe(false);
    });
});
