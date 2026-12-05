import {describe, expect, it} from 'vitest';
import {BUILTIN_GLOSSARIES} from '@/src/core/glossary/builtins';
import {GLOSSARY_LIMITS, type GlossaryLibrary} from '@/src/core/glossary';
import {
    getGlossaryWorkspaceMessage,
    glossaryWorkspaceChineseMessages,
    glossaryWorkspaceMessages,
    type GlossaryWorkspaceMessageKey,
} from '@/src/core/i18n/messages/glossaryWorkspace';
import {
    buildBaseLanguageOptions,
    buildInstalledBuiltinMap,
    filterBuiltinGlossaries,
    formatGlossaryLanguageLabel,
    getBuiltinIconName,
    getGlossaryCapacity,
    parseGlossaryDomainsInput,
    summarizeLibraryScope,
    withCurrentLanguageOption,
} from '@/src/features/glossary/model/glossaryViewModel';

function sampleLibrary(overrides: Partial<GlossaryLibrary> = {}): GlossaryLibrary {
    return {
        id: 'lib-1',
        name: '技术词库',
        enabled: true,
        sourceLanguage: '',
        targetLanguage: 'zh-hans',
        domains: [],
        entries: [{id: 'term-1', source: 'token', target: '词元', caseSensitive: false}],
        ...overrides,
    };
}

describe('glossaryWorkspace modular i18n', () => {
    it('keeps identical key parity across all 8 locales with non-empty strings', () => {
        const expectedKeys = Object.keys(glossaryWorkspaceChineseMessages).sort();
        expect(expectedKeys.length).toBeGreaterThan(10);
        for (const [locale, bundle] of Object.entries(glossaryWorkspaceMessages)) {
            expect(Object.keys(bundle).sort(), locale).toEqual(expectedKeys);
            for (const key of expectedKeys) {
                expect(bundle[key as GlossaryWorkspaceMessageKey].trim().length, `${locale}:${key}`).toBeGreaterThan(0);
            }
        }
    });

    it('formats placeholders, preserves unknown placeholders, and falls back to zh-CN for unknown locales', () => {
        expect(getGlossaryWorkspaceMessage('en-US', 'tabMyLibraries')).toBe('My Glossaries');
        expect(getGlossaryWorkspaceMessage('zh-CN', 'addedCount', {count: 3})).toBe('已添加 3');
        expect(getGlossaryWorkspaceMessage('en-US', 'filterCount', {matched: 4, total: 20})).toBe('4 / 20');
        expect(getGlossaryWorkspaceMessage('ja-JP', 'addedCount', {})).toBe('{count} 件追加済み');
        expect(getGlossaryWorkspaceMessage('invalid-locale', 'tabBuiltins')).toBe('内置词库');
    });
});

describe('glossaryViewModel pure helpers', () => {
    it('builds deduplicated language options and preserves unknown custom codes', () => {
        const base = buildBaseLanguageOptions('zh-CN');
        expect(base.some(item => item.value === 'zh-hans')).toBe(true);
        expect(base.some(item => item.value === 'zh-hant')).toBe(true);
        expect(base.some(item => item.value === 'de')).toBe(true);
        expect(new Set(base.map(item => item.value)).size).toBe(base.length);

        expect(withCurrentLanguageOption(base, '')).toEqual(base);
        expect(withCurrentLanguageOption(base, 'zh-hans')).toEqual(base);
        const withCustom = withCurrentLanguageOption(base, 'eo');
        expect(withCustom.at(-1)).toEqual({value: 'eo', label: 'eo'});

        expect(formatGlossaryLanguageLabel('', base, '不限语言')).toBe('不限语言');
        expect(formatGlossaryLanguageLabel('zh-hans', base, '不限语言')).toBe('简体中文');
        expect(formatGlossaryLanguageLabel('eo', base, '不限语言')).toBe('eo');
    });

    it('summarizes language and domain scope cleanly for empty, single, and multiple domains', () => {
        const base = buildBaseLanguageOptions('zh-CN');
        expect(summarizeLibraryScope(sampleLibrary(), base, '不限语言', '所有网站')).toEqual({
            languageLabel: '不限语言 → 简体中文',
            domainLabel: '所有网站',
            domainTitle: '所有网站',
            hasDomainFilter: false,
        });
        expect(summarizeLibraryScope(
            sampleLibrary({sourceLanguage: 'en', domains: ['docs.example.com']}),
            base,
            '不限语言',
            '所有网站',
        )).toEqual({
            languageLabel: 'English → 简体中文',
            domainLabel: 'docs.example.com',
            domainTitle: 'docs.example.com',
            hasDomainFilter: true,
        });
        expect(summarizeLibraryScope(
            sampleLibrary({domains: ['a.example.com', 'b.example.com', '*.c.example.com']}),
            base,
            '不限语言',
            '所有网站',
        )).toEqual({
            languageLabel: '不限语言 → 简体中文',
            domainLabel: 'a.example.com +2',
            domainTitle: 'a.example.com, b.example.com, *.c.example.com',
            hasDomainFilter: true,
        });
    });

    it('validates and deduplicates newline domain inputs', () => {
        expect(parseGlossaryDomainsInput('')).toEqual({ok: true, domains: []});
        expect(parseGlossaryDomainsInput(' EXAMPLE.com \r\n*.docs.example.com\nexample.com\n')).toEqual({
            ok: true,
            domains: ['example.com', '*.docs.example.com'],
        });
        expect(parseGlossaryDomainsInput('https://example.com/path')).toEqual({ok: false});
        const tooMany = Array.from({length: GLOSSARY_LIMITS.domainsPerLibrary + 1}, (_, index) => `d${index}.example.com`).join('\n');
        expect(parseGlossaryDomainsInput(tooMany)).toEqual({ok: false});
    });

    it('computes library and entry capacity in a single snapshot', () => {
        const empty = getGlossaryCapacity([]);
        expect(empty.libraryCount).toBe(0);
        expect(empty.totalEntries).toBe(0);
        expect(empty.atLibraryLimit).toBe(false);
        expect(empty.isAtEntryLimit(undefined)).toBe(false);
        expect(empty.canAddLibraryEntries(50)).toBe(true);

        const maxEntriesLib = sampleLibrary({
            entries: Array.from({length: GLOSSARY_LIMITS.entriesPerLibrary}, (_, i) => ({
                id: `t-${i}`,
                source: `s-${i}`,
                target: 't',
                caseSensitive: false,
            })),
        });
        const nearFull = getGlossaryCapacity([maxEntriesLib]);
        expect(nearFull.isAtEntryLimit(maxEntriesLib)).toBe(true);
        expect(nearFull.canAddLibraryEntries(GLOSSARY_LIMITS.totalEntries)).toBe(false);

        const fullLibraries = getGlossaryCapacity(
            Array.from({length: GLOSSARY_LIMITS.libraries}, (_, i) => sampleLibrary({id: `g-${i}`, entries: []})),
        );
        expect(fullLibraries.atLibraryLimit).toBe(true);
        expect(fullLibraries.canAddLibraryEntries(1)).toBe(false);
    });

    it('builds O(1) installed builtin map and filters presets by name, description, and terms', () => {
        const firstAi = sampleLibrary({id: 'first', preset: {id: 'ai-en-zh-hans', version: 2}});
        const duplicateAi = sampleLibrary({id: 'second', preset: {id: 'ai-en-zh-hans', version: 2}});
        const plain = sampleLibrary({id: 'plain'});
        const map = buildInstalledBuiltinMap([plain, firstAi, duplicateAi]);
        expect(map.size).toBe(1);
        expect(map.get('ai-en-zh-hans')).toBe(firstAi);

        expect(filterBuiltinGlossaries(BUILTIN_GLOSSARIES, '   ', p => p.id, p => p.descriptionKey)).toHaveLength(BUILTIN_GLOSSARIES.length);
        expect(filterBuiltinGlossaries(BUILTIN_GLOSSARIES, 'finance', p => p.id, p => p.descriptionKey).map(p => p.id))
            .toEqual(['finance-en-zh-hans']);
        expect(filterBuiltinGlossaries(BUILTIN_GLOSSARIES, 'desc-match', () => 'other', p => p.id === 'hardware-en-zh-hans' ? 'desc-match' : '').map(p => p.id))
            .toEqual(['hardware-en-zh-hans']);
        expect(filterBuiltinGlossaries(BUILTIN_GLOSSARIES, '大语言模型', () => '', () => '').map(p => p.id))
            .toEqual(['ai-en-zh-hans']);
        expect(filterBuiltinGlossaries(BUILTIN_GLOSSARIES, 'PyTorch', () => '', () => '').map(p => p.id))
            .toEqual(['product-names']);
    });

    it('maps every builtin preset category to a valid semantic UiIcon name', () => {
        expect(getBuiltinIconName('ai-en-zh-hans')).toBe('sparkles');
        expect(getBuiltinIconName('software-en-zh-hans')).toBe('code');
        expect(getBuiltinIconName('finance-en-zh-hans')).toBe('chart');
        expect(getBuiltinIconName('hardware-en-zh-hans')).toBe('sliders');
        expect(getBuiltinIconName('networking-en-zh-hans')).toBe('globe');
        expect(getBuiltinIconName('mathematics-en-zh-hans')).toBe('target');
        expect(getBuiltinIconName('product-names')).toBe('layers');
        expect(getBuiltinIconName('research-en-zh-hans')).toBe('book');
    });
});
