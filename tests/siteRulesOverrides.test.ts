import {describe, expect, it, vi} from 'vitest';
import {
    applySiteOverrideSelectorPatch,
    compressSiteOverride,
    normalizeSiteOverrideStore,
    parseSiteOverridePattern,
    resolveSiteOverride,
    setSiteOverride,
    SITE_OVERRIDE_LIMITS,
    type SiteOverrideStore,
} from '@/src/features/site-rules/siteOverrides';
import {
    loadSiteOverrides,
    saveSiteOverrides,
    SITE_OVERRIDES_STORAGE_KEY,
    updateSiteOverride,
    type SiteOverrideStorageArea,
} from '@/src/features/site-rules/siteOverrideStorage';
import * as siteRulesPublic from '@/src/features/site-rules/public';
import {normalizeSiteAdaptationSettings} from '@/src/core/site-adaptation/schema';
import type {SiteRulePack} from '@/src/core/site-adaptation/types';

function createMemoryStorage(initial: Record<string, unknown> = {}): SiteOverrideStorageArea & {data: Record<string, unknown>} {
    const data: Record<string, unknown> = {...initial};
    return {
        data,
        async get(key) {
            return key in data ? {[key]: data[key]} : {};
        },
        async set(items) {
            Object.assign(data, items);
        },
        async remove(key) {
            delete data[key];
        },
    };
}

describe('siteOverrides pattern parsing and normalization', () => {
    it('parses valid exact, wildcard, and path-prefix patterns and rejects invalid inputs', () => {
        expect(parseSiteOverridePattern('Docs.Example.COM./guide/')).toEqual({
            key: 'docs.example.com/guide',
            host: 'docs.example.com',
            wildcard: false,
            pathPrefix: '/guide',
        });
        expect(parseSiteOverridePattern('*.example.com/')).toEqual({
            key: '*.example.com',
            host: 'example.com',
            wildcard: true,
            pathPrefix: '',
        });
        expect(parseSiteOverridePattern('example.com')).toEqual({
            key: 'example.com',
            host: 'example.com',
            wildcard: false,
            pathPrefix: '',
        });

        expect(parseSiteOverridePattern(123)).toBeNull();
        expect(parseSiteOverridePattern('')).toBeNull();
        expect(parseSiteOverridePattern('https://example.com')).toBeNull();
        expect(parseSiteOverridePattern('example.com:8080')).toBeNull();
        expect(parseSiteOverridePattern('example.com/a?b=1')).toBeNull();
        expect(parseSiteOverridePattern('example.com/a#top')).toBeNull();
        expect(parseSiteOverridePattern('example.com/a*')).toBeNull();
        expect(parseSiteOverridePattern('example.com/a b')).toBeNull();
    });

    it('normalizes persisted stores, drops invalid entries, deduplicates canonical keys, and caps entry count', () => {
        expect(normalizeSiteOverrideStore(null)).toEqual({});
        expect(normalizeSiteOverrideStore(['not-an-object'])).toEqual({});

        const store = normalizeSiteOverrideStore({
            'Example.com/': {
                targetLanguage: '  ja  ',
                service: 'deepl',
                displayMode: 'single',
                autoTranslate: 'always',
                selectorPatch: {
                    exclude: ['+ .ad', 42, `+ .${'x'.repeat(SITE_OVERRIDE_LIMITS.patchLength)}`],
                    content: ['+ .article'],
                },
                unknownField: 'ignored',
            },
            // Duplicate canonical key should be ignored
            'example.com': {targetLanguage: 'fr'},
            // Empty after normalization should be dropped
            'empty.example.com': {
                targetLanguage: '   ',
                service: 'x'.repeat(SITE_OVERRIDE_LIMITS.valueLength + 1),
                displayMode: 'invalid',
                autoTranslate: 'inherit',
                selectorPatch: {exclude: ['+ > bad']},
            },
            'non-object.example.com': 'bad',
            'bad host': {targetLanguage: 'en'},
        });

        expect(store).toEqual({
            'example.com': {
                targetLanguage: 'ja',
                service: 'deepl',
                displayMode: 'single',
                autoTranslate: 'always',
                selectorPatch: {
                    exclude: ['+ .ad'],
                    content: ['+ .article'],
                },
            },
        });

        // Respects max entry limit
        const oversized: Record<string, {targetLanguage: string}> = {};
        for (let i = 0; i <= SITE_OVERRIDE_LIMITS.entries; i += 1) {
            oversized[`s${i}.example.com`] = {targetLanguage: 'zh-CN'};
        }
        expect(Object.keys(normalizeSiteOverrideStore(oversized))).toHaveLength(SITE_OVERRIDE_LIMITS.entries);
    });
});

describe('siteOverrides resolution precedence, compression, and patch wiring', () => {
    it('resolves exact host + longest path > wildcard + path > registrable domain deterministically', () => {
        const store: SiteOverrideStore = {
            'example.com': {
                targetLanguage: 'zh-CN',
                service: 'google',
                displayMode: 'bilingual',
                autoTranslate: 'always',
                selectorPatch: {exclude: ['+ .base-ad']},
            },
            '*.example.com/docs': {
                service: 'deepl',
                selectorPatch: {exclude: ['+ .wild-ad']},
            },
            'api.example.com': {
                displayMode: 'single',
            },
            'api.example.com/docs': {
                targetLanguage: 'ja',
                selectorPatch: {exclude: ['- .base-ad', '+ .docs-ad']},
            },
            'api.example.com/docs/v2': {
                targetLanguage: 'ko',
                autoTranslate: 'never',
            },
            'api.example.com/docs2': {
                targetLanguage: 'fr',
            },
            'other.example.org': {
                targetLanguage: 'de',
            },
            // Invalid key in manually constructed store is skipped safely
            'bad host': {targetLanguage: 'es'},
        };

        const resolved = resolveSiteOverride(store, 'https://api.example.com/docs/v2/getting-started');
        expect(resolved).toEqual({
            patterns: [
                'example.com',
                '*.example.com/docs',
                'api.example.com',
                'api.example.com/docs',
                'api.example.com/docs/v2',
            ],
            override: {
                targetLanguage: 'ko',
                service: 'deepl',
                displayMode: 'single',
                autoTranslate: 'never',
                selectorPatch: {
                    exclude: ['+ .wild-ad', '- .base-ad', '+ .docs-ad'],
                },
            },
        });

        // Path boundary check: /docs2 must not match /docs
        const docs2 = resolveSiteOverride(store, 'https://api.example.com/docs2');
        expect(docs2?.override.targetLanguage).toBe('fr');
        expect(docs2?.patterns).not.toContain('api.example.com/docs');

        // Exact path match without trailing slash
        expect(resolveSiteOverride({'a.test/path': {targetLanguage: 'en'}}, 'https://a.test/path')?.override.targetLanguage).toBe('en');

        // Wildcard matches apex domain too; tie-breaker on same tier+length sorts by key in both directions
        const apex = resolveSiteOverride({
            '*.other.test': {service: 's0'},
            '*.b.test': {service: 's1'},
            'a.b.test': {service: 's2'},
        }, 'https://b.test/');
        expect(apex).toEqual({patterns: ['*.b.test'], override: {service: 's1'}});

        const wildTieA = resolveSiteOverride({
            '*.sub.example.com': {service: 'deep'},
            '*.example.com': {service: 'shallow'},
        }, 'https://x.sub.example.com/');
        expect(wildTieA?.patterns).toEqual(['*.example.com', '*.sub.example.com']);
        const wildTieB = resolveSiteOverride({
            '*.example.com': {service: 'shallow'},
            '*.sub.example.com': {service: 'deep'},
        }, 'https://x.sub.example.com/');
        expect(wildTieB?.patterns).toEqual(['*.example.com', '*.sub.example.com']);

        // Non-matching, invalid URL, and non-http(s) URLs return null
        expect(resolveSiteOverride(store, 'https://unmatched.net/')).toBeNull();
        expect(resolveSiteOverride(store, 'not-a-url')).toBeNull();
        expect(resolveSiteOverride(store, 'chrome://extensions')).toBeNull();
        // Public suffix cannot match via registrable domain tier
        expect(resolveSiteOverride({'co.uk': {targetLanguage: 'en'}}, 'https://news.co.uk/')).toBeNull();
    });

    it('compresses fields matching global defaults back to inherited and removes empty entries', () => {
        const defaults = {
            targetLanguage: 'zh-CN',
            service: 'google',
            displayMode: 'bilingual' as const,
            autoTranslate: 'always' as const,
        };

        expect(compressSiteOverride({
            targetLanguage: 'zh-CN',
            service: 'google',
            displayMode: 'bilingual',
            autoTranslate: 'always',
        }, defaults)).toBeNull();

        expect(compressSiteOverride({
            targetLanguage: 'ja',
            service: 'google',
            displayMode: 'single',
            autoTranslate: 'inherit',
            selectorPatch: {exclude: ['+ .ad']},
        }, defaults)).toEqual({
            targetLanguage: 'ja',
            displayMode: 'single',
            selectorPatch: {exclude: ['+ .ad']},
        });

        // Default parameter path (empty defaults)
        expect(compressSiteOverride({autoTranslate: 'never'})).toEqual({autoTranslate: 'never'});

        let store: SiteOverrideStore = {};
        store = setSiteOverride(store, 'invalid host', {targetLanguage: 'en'}, defaults);
        expect(store).toEqual({});

        store = setSiteOverride(store, 'Docs.Example.com/guide/', {targetLanguage: 'ja', service: 'google'}, defaults);
        expect(store).toEqual({'docs.example.com/guide': {targetLanguage: 'ja'}});

        // Resetting back to defaults removes entry
        store = setSiteOverride(store, 'docs.example.com/guide', {targetLanguage: 'zh-CN'}, defaults);
        expect(store).toEqual({});

        // Capacity guard prevents adding new entries beyond limit, but allows updating existing entry
        const full: SiteOverrideStore = {};
        for (let i = 0; i < SITE_OVERRIDE_LIMITS.entries; i += 1) {
            full[`h${i}.example.com`] = {targetLanguage: 'en'};
        }
        expect(setSiteOverride(full, 'overflow.example.com', {targetLanguage: 'ja'})).toBe(full);
        expect(setSiteOverride(full, 'h0.example.com', {targetLanguage: 'fr'})['h0.example.com']).toEqual({targetLanguage: 'fr'});
    });

    it('applies matched site override selectorPatch into site-adaptation settings', () => {
        const builtin: SiteRulePack = {
            version: 1,
            rules: [{id: 'site-a', name: 'Site A', match: {hosts: ['a.example.com']}, exclude: ['.old']}],
        };
        const settings = normalizeSiteAdaptationSettings({});
        const store: SiteOverrideStore = {
            'a.example.com': {selectorPatch: {exclude: ['- .old', '+ .new']}},
            'b.example.com': {targetLanguage: 'ja'},
        };

        const patched = applySiteOverrideSelectorPatch(settings, builtin, store, new URL('https://a.example.com/'));
        expect(patched.custom.rules).toHaveLength(1);
        expect(patched.custom.rules[0]!.id).toBe('site-a');
        expect(patched.custom.rules[0]!.exclude).toEqual(['- .old', '+ .new']);

        // No selectorPatch -> returns exact same settings object
        expect(applySiteOverrideSelectorPatch(settings, builtin, store, new URL('https://b.example.com/'))).toBe(settings);
    });
});

describe('siteOverrideStorage persistence and public barrel', () => {
    it('loads, saves, deletes empty stores, and serializes concurrent updates cleanly', async () => {
        const area = createMemoryStorage();
        expect(await loadSiteOverrides(area)).toEqual({});

        await saveSiteOverrides({'example.com': {targetLanguage: 'ja'}}, area);
        expect(area.data[SITE_OVERRIDES_STORAGE_KEY]).toEqual({'example.com': {targetLanguage: 'ja'}});
        expect(await loadSiteOverrides(area)).toEqual({'example.com': {targetLanguage: 'ja'}});

        // Concurrent updates are serialized and do not overwrite each other
        const [first, second] = await Promise.all([
            updateSiteOverride('a.example.com', {service: 'deepl'}, {}, area),
            updateSiteOverride('b.example.com', {displayMode: 'single'}, {}, area),
        ]);
        expect(first).toEqual({'example.com': {targetLanguage: 'ja'}, 'a.example.com': {service: 'deepl'}});
        expect(second).toEqual({
            'example.com': {targetLanguage: 'ja'},
            'a.example.com': {service: 'deepl'},
            'b.example.com': {displayMode: 'single'},
        });

        // Saving empty store removes storage key
        await saveSiteOverrides({}, area);
        expect(SITE_OVERRIDES_STORAGE_KEY in area.data).toBe(false);

        // Failed update does not poison subsequent queued updates
        const failingArea: SiteOverrideStorageArea = {
            get: vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue({}),
            set: vi.fn().mockResolvedValue(undefined),
            remove: vi.fn().mockResolvedValue(undefined),
        };
        await expect(updateSiteOverride('x.example.com', {targetLanguage: 'en'}, {}, failingArea)).rejects.toThrow('boom');
        await expect(updateSiteOverride('x.example.com', {targetLanguage: 'en'}, {}, failingArea)).resolves.toEqual({
            'x.example.com': {targetLanguage: 'en'},
        });
    });

    it('re-exports picker, override, storage, and patch APIs via public barrel', () => {
        expect(siteRulesPublic.startRuleElementPicker).toBeTypeOf('function');
        expect(siteRulesPublic.isRuleElementPickerActive).toBeTypeOf('function');
        expect(siteRulesPublic.buildPickSelectorPatch).toBeTypeOf('function');
        expect(siteRulesPublic.resolveSiteOverride).toBe(resolveSiteOverride);
        expect(siteRulesPublic.updateSiteOverride).toBe(updateSiteOverride);
        expect(siteRulesPublic.upsertSelectorPatchRule).toBeTypeOf('function');
    });
});
