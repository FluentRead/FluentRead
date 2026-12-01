import {describe, expect, it} from 'vitest';
import {
    buildEnhancedAnkiTsv,
    buildObsidianMarkdownBundle,
    buildZoteroExport,
} from '@/src/features/vocabulary/domain/exporters';
import type {VocabularyEntry} from '@/src/features/vocabulary/learningModel';
import type {MaterialRecord} from '@/src/features/vocabulary/materialProtocol';

function makeEntry(overrides: Partial<VocabularyEntry> = {}): VocabularyEntry {
    return {
        id: 'entry-1',
        identityKey: 'en\u0000serendipity',
        sourceLanguage: 'en',
        term: 'serendipity',
        normalizedTerm: 'serendipity',
        translations: {
            'zh-Hans': {text: '意外发现珍宝的运气', updatedAt: 2_000},
            'ja': {text: '思わぬ発見', updatedAt: 1_000},
        },
        phonetic: '/ˌser.ənˈdɪp.ə.ti/',
        partOfSpeech: 'noun',
        note: 'Often used for fortunate discoveries.',
        noteUpdatedAt: 2_000,
        contexts: [
            {
                text: 'Meeting her at the conference was pure serendipity.',
                sourceUrl: 'https://example.com/private-essay',
                pageTitle: 'Private Essay',
                capturedAt: 2_000,
            },
        ],
        createdAt: 1_000,
        updatedAt: 2_000,
        lastSeenAt: 2_000,
        encounterCount: 2,
        masteryLevel: 2,
        status: 'learning',
        nextReviewAt: 5_000,
        lastReviewedAt: 2_000,
        reviewCount: 1,
        lapseCount: 0,
        schemaVersion: 1,
        ...overrides,
    };
}

function makeMaterial(overrides: Partial<MaterialRecord> = {}): MaterialRecord {
    return {
        id: 'mat-1',
        identityKey: 'article:https://example.com/private-essay',
        kind: 'article',
        title: 'Private Essay {2026} #1',
        source: {kind: 'article', url: 'https://user:secret@example.com/private-essay', title: 'Private Essay'},
        topics: ['Reading', 'Language'],
        references: [
            {kind: 'vocabulary', id: 'entry-1', excerpt: 'serendipity'},
            {kind: 'vocabulary', id: 'entry-2', excerpt: 'resilient'},
            {kind: 'vocabulary', id: 'entry-1', excerpt: 'duplicate-ref'},
            {kind: 'note', id: 'note-1', excerpt: 'Key passage', note: 'My private reflection'},
            {kind: 'note', id: 'note-empty'},
        ],
        createdAt: Date.UTC(2026, 4, 15),
        updatedAt: Date.UTC(2026, 4, 16),
        lastReadAt: Date.UTC(2026, 4, 17),
        archivedAt: null,
        ...overrides,
    };
}

describe('vocabulary rich exporters: Anki Cloze TSV, Obsidian Markdown, and Zotero', () => {
    it('builds enhanced Anki TSV in standard and cloze modes with privacy redaction by default', () => {
        const dueEntry = makeEntry();
        const futureEntry = makeEntry({
            id: 'entry-2',
            term: 'resilient',
            normalizedTerm: 'resilient',
            translations: {},
            phonetic: '',
            partOfSpeech: '',
            note: undefined,
            contexts: [{
                text: 'A resilient system recovers fast.',
                pageTitle: 'Systems Paper',
                document: {fingerprint: 'fp-sys', page: 12, section: 'Ch3'},
                capturedAt: 3_000,
            }],
            status: 'familiar',
            masteryLevel: 3,
            nextReviewAt: 99_999,
        });
        const videoEntry = makeEntry({
            id: 'entry-3',
            term: 'ephemeral',
            normalizedTerm: 'ephemeral',
            contexts: [{
                text: 'Ephemeral moments fade.',
                sourceUrl: 'not-a-valid-url',
                pageTitle: 'My Video',
                video: {platform: 'bilibili', startMs: 12_000, endMs: 15_000},
                capturedAt: 4_000,
            }],
            nextReviewAt: null,
        });
        const noContextEntry = makeEntry({
            id: 'entry-4',
            term: 'plain',
            contexts: [],
            sourceLanguage: '!!!',
        });
        const pageTitleOnlyEntry = makeEntry({
            id: 'entry-5',
            term: 'solo',
            contexts: [{text: 'Solo context.', pageTitle: 'Local Note', capturedAt: 1_000}],
        });

        // Default privacy: includePrivateContext = false strips context and source!
        const standardPrivate = buildEnhancedAnkiTsv([dueEntry, futureEntry]);
        expect(standardPrivate).toContain('#columns:Term\tPhonetic\tPartOfSpeech\tMeaning\tExplanation\tContext\tSource\tTags');
        expect(standardPrivate).toContain('/ˌser.ənˈdɪp.ə.ti/\tnoun\t意外发现珍宝的运气');
        expect(standardPrivate).not.toContain('Private Essay');
        expect(standardPrivate).not.toContain('https://example.com');
        expect(standardPrivate).not.toContain('Meeting her at the conference');

        // Opt-in context + targetLanguage + dueOnly + entryIds filter
        const standardFull = buildEnhancedAnkiTsv([dueEntry, futureEntry, videoEntry, noContextEntry, pageTitleOnlyEntry], {
            includePrivateContext: true,
            targetLanguage: 'ja',
        });
        expect(standardFull).toContain('思わぬ発見');
        expect(standardFull).toContain('https://example.com/private-essay');
        expect(standardFull).toContain('Systems Paper · p.12 · Ch3');
        expect(standardFull).toContain('My Video · 00:12–00:15');
        expect(standardFull).toContain('Local Note');
        expect(standardFull).toContain('lang-unknown');

        // Cloze mode with privacy default hides original sentence and uses bare cloze token
        const clozePrivate = buildEnhancedAnkiTsv([dueEntry, futureEntry], {mode: 'cloze', dueOnly: true, now: 10_000});
        expect(clozePrivate).toContain('#columns:Text\tExtra\tPhonetic\tPartOfSpeech\tSource\tTags');
        expect(clozePrivate).toContain('{{c1::serendipity}}\t意外发现珍宝的运气 — Often used for fortunate discoveries.');
        expect(clozePrivate).not.toContain('resilient');
        expect(clozePrivate).not.toContain('Meeting her');

        // Cloze mode with includePrivateContext produces real sentence cloze
        const clozeFull = buildEnhancedAnkiTsv([dueEntry, futureEntry, noContextEntry], {
            mode: 'cloze',
            includePrivateContext: true,
            entryIds: new Set(['entry-1', 'entry-4']),
        });
        expect(clozeFull).toContain('Meeting her at the conference was pure {{c1::serendipity}}.');
        expect(clozeFull).toContain('{{c1::plain}}');
        expect(clozeFull).not.toContain('resilient');
        const clozeWithoutNote = buildEnhancedAnkiTsv([futureEntry], {mode: 'cloze', includePrivateContext: false});
        expect(clozeWithoutNote).toContain('{{c1::resilient}}');

        // Document context without optional page/section & video without pageTitle
        const minimalDoc = makeEntry({
            id: 'entry-doc-min',
            contexts: [{text: 'Doc text.', document: {fingerprint: 'fp-min'}, capturedAt: 1}],
        });
        const minimalVideo = makeEntry({
            id: 'entry-vid-min',
            contexts: [{text: 'Vid text.', video: {platform: 'web', startMs: 1000, endMs: 2000}, capturedAt: 1}],
        });
        const minimalOut = buildEnhancedAnkiTsv([minimalDoc, minimalVideo], {includePrivateContext: true});
        expect(minimalOut).toContain('Document');
        expect(minimalOut).toContain('Video · 00:01–00:02');
    });

    it('builds Obsidian Markdown bundle with YAML frontmatter, callouts, cloze, wikilinks, and privacy default', () => {
        const e1 = makeEntry();
        const e2 = makeEntry({
            id: 'entry-2',
            term: 'resilient',
            normalizedTerm: 'resilient',
            phonetic: '',
            partOfSpeech: '',
            note: '',
            translations: {},
            contexts: [{text: 'Stay resilient.', capturedAt: 2_000}],
            nextReviewAt: null,
        });
        const e3 = makeEntry({
            id: 'entry-3',
            term: '///',
            contexts: [{text: 'Unrelated sentence without term.', capturedAt: 2_000}],
        });
        const mat = makeMaterial();

        // Privacy default omits source, quote callout, cloze, and related wikilinks
        const privateBundle = buildObsidianMarkdownBundle([e1, e2], [mat]);
        expect(privateBundle.count).toBe(2);
        expect(privateBundle.notes[0].content).toContain('tags:\n  - fluentread\n  - vocabulary/learning\n  - lang/en');
        expect(privateBundle.notes[0].content).toContain('mastery: 2');
        expect(privateBundle.notes[0].content).toContain('next_review: "1970-01-01T00:00:05.000Z"');
        expect(privateBundle.notes[0].content).not.toContain('source:');
        expect(privateBundle.notes[0].content).not.toContain('> [!quote]');
        expect(privateBundle.notes[0].content).not.toContain('[[Private Essay');

        // Opt-in context includes YAML source wikilink, quote callout, cloze callout, and related wikilinks
        const matWithMissingSibling = makeMaterial({
            references: [
                ...mat.references,
                {kind: 'vocabulary', id: 'entry-not-in-export'},
            ],
        });
        const fullBundle = buildObsidianMarkdownBundle([e1, e2, e3], [matWithMissingSibling], {
            includePrivateContext: true,
        });
        expect(fullBundle.count).toBe(3);
        const note1 = fullBundle.notes[0].content;
        expect(note1).toContain('source: "[[Private Essay {2026} 1]]"');
        expect(note1).toContain('> [!quote] Context');
        expect(note1).toContain('Meeting her at the conference was pure serendipity.');
        expect(note1).toContain('> [!tip] Cloze');
        expect(note1).toContain('pure ____.');
        expect(note1).toContain('## Explanation');
        expect(note1).toContain('[[Private Essay {2026} 1]]');
        expect(note1).toContain('[[resilient]]');
        expect(fullBundle.notes[2].fileName).toBe('term-3.md');
        expect(fullBundle.notes[2].title).toBe('Untitled');
        expect(fullBundle.markdown).toContain('\n\n---\n\n');
    });

    it('builds Zotero CSL-JSON, BibTeX, and Markdown notes with privacy redaction by default', () => {
        const entries = [
            makeEntry(),
            makeEntry({id: 'entry-2', term: 'resilient', translations: {}}),
        ];
        const article = makeMaterial();
        const duplicateTitleDoc = makeMaterial({
            id: 'mat-2',
            kind: 'document',
            title: 'Private Essay {2026} #1',
            source: {kind: 'document', fingerprint: 'fp-doc-1', url: 'file:///Users/me/secret.pdf'},
            topics: [],
            references: [],
            lastReadAt: 0,
        });
        const videoMat = makeMaterial({
            id: 'mat-3',
            kind: 'video',
            title: '!!!',
            source: {kind: 'video', url: 'not-a-url'},
            topics: ['Lecture'],
            references: [{kind: 'vocabulary', id: 'entry-1'}, {kind: 'vocabulary', id: 'deleted-entry'}],
        });
        const noUrlDoc = makeMaterial({
            id: 'mat-4',
            kind: 'document',
            title: 'Local Notes',
            source: {kind: 'document', fingerprint: 'fp-no-url'},
            topics: [],
            references: [{kind: 'note', id: 'note-only-empty'}],
        });
        const materials = [article, duplicateTitleDoc, videoMat, noUrlDoc];

        // CSL-JSON privacy default
        const cslPrivate = JSON.parse(buildZoteroExport(materials, entries, 'csl-json', {now: Date.UTC(2026, 5, 1)})) as Array<Record<string, unknown>>;
        expect(cslPrivate).toHaveLength(4);
        expect(cslPrivate[0]).toMatchObject({id: 'mat-1', type: 'webpage', title: 'Private Essay {2026} #1', keyword: 'Reading, Language'});
        expect(cslPrivate[0].URL).toBeUndefined();
        expect(cslPrivate[0].note).toBeUndefined();
        expect(cslPrivate[1].type).toBe('document');
        expect(cslPrivate[2].type).toBe('motion_picture');

        // CSL-JSON with includePrivateContext = true
        const cslFull = JSON.parse(buildZoteroExport(materials, entries, 'csl-json', {includePrivateContext: true})) as Array<Record<string, unknown>>;
        expect(cslFull[0].URL).toBe('https://example.com/private-essay');
        expect(cslFull[0].note).toContain('My private reflection');
        expect(cslFull[0].note).toContain('serendipity: 意外发现珍宝的运气');
        expect(cslFull[0].note).toContain('resilient');
        expect(cslFull[1].URL).toBeUndefined(); // file:// URL never exported
        expect(cslFull[2].URL).toBeUndefined(); // invalid URL never exported

        // BibTeX format: key deduplication, escaping, privacy redaction
        const bibPrivate = buildZoteroExport(materials, entries, 'bibtex');
        expect(bibPrivate).toContain('@online{privateessay202612026,');
        expect(bibPrivate).toContain('@misc{privateessay202612026_2,');
        expect(bibPrivate).toContain('@misc{video2026,');
        expect(bibPrivate).toContain('title = {Private Essay \\{2026\\} \\#1}');
        expect(bibPrivate).not.toContain('url =');
        expect(bibPrivate).not.toContain('note =');

        const bibFull = buildZoteroExport(materials, entries, 'bibtex', {includePrivateContext: true});
        expect(bibFull).toContain('url = {https://example.com/private-essay}');
        expect(bibFull).toContain('note = {');

        // Markdown notes format
        const mdPrivate = buildZoteroExport(materials, entries, 'markdown-notes');
        expect(mdPrivate).toContain('# Private Essay {2026} #1');
        expect(mdPrivate).toContain('## Vocabulary');
        expect(mdPrivate).toContain('- **serendipity**: 意外发现珍宝的运气');
        expect(mdPrivate).toContain('- **resilient**');
        expect(mdPrivate).not.toContain('My private reflection');
        expect(mdPrivate).not.toContain('https://example.com/private-essay');

        const mdFull = buildZoteroExport(materials, entries, 'markdown-notes', {includePrivateContext: true});
        expect(mdFull).toContain('- URL: https://example.com/private-essay');
        expect(mdFull).toContain('## Notes');
        expect(mdFull).toContain('> Key passage');
        expect(mdFull).toContain('My private reflection');
        expect(mdFull).toContain('Often used for fortunate discoveries.');
    });

    it('guards Anki Cloze against $-patterns, delimiters, and leading # rows, escapes Markdown/BibTeX safely, handles non-finite dates, and deduplicates reserved Obsidian filenames', () => {
        // MEDIUM #7: $-patterns, :: and }} delimiters, and leading # column-0 terms
        const dollarEntry = makeEntry({
            id: 'e-dollar',
            term: 'cost $1 & $$',
            normalizedTerm: 'cost $1 & $$',
            contexts: [{text: 'This will cost $1 & $$ today.', capturedAt: 1_000}],
        });
        const delimEntry = makeEntry({
            id: 'e-delim',
            term: 'std::vec}}',
            normalizedTerm: 'std::vec}}',
            contexts: [{text: 'Use std::vec}} safely.', capturedAt: 1_000}],
        });
        const hashEntry = makeEntry({
            id: 'e-hash',
            term: '#define',
            normalizedTerm: '#define',
            contexts: [{text: '#define MAX 100', capturedAt: 1_000}],
        });

        const clozeTsv = buildEnhancedAnkiTsv([dollarEntry, delimEntry, hashEntry], {
            mode: 'cloze',
            includePrivateContext: true,
        });
        expect(clozeTsv).toContain('This will {{c1::cost $1 & $$}} today.');
        expect(clozeTsv).toContain('{{c1::std: :vec} }}}');
        expect(clozeTsv).not.toContain('{{c1::std::vec}}}}');
        const stdTsv = buildEnhancedAnkiTsv([hashEntry]);
        const dataLines = stdTsv.split('\n').filter(line => !line.startsWith('#separator:') && !line.startsWith('#html:') && !line.startsWith('#columns:'));
        expect(dataLines[0].startsWith('"#define"\t')).toBe(true);
        const hashSentenceCloze = buildEnhancedAnkiTsv([makeEntry({
            id: 'e-hash-ctx',
            term: 'MAX',
            contexts: [{text: '#define MAX 100', capturedAt: 1_000}],
        })], {mode: 'cloze', includePrivateContext: true});
        expect(hashSentenceCloze).toContain('"#define {{c1::MAX}} 100"\t');

        // MEDIUM #10: HTML escaping, newline/backtick sanitization, Windows reserved slugs, leading dots, and filename deduplication
        const xssEntry = makeEntry({
            id: 'e-xss',
            term: 'CON',
            phonetic: '/kɒn/`bad`\nline',
            partOfSpeech: '<b>noun</b>\nextra',
            translations: {'zh-Hans': {text: '<script>alert(1)</script>', updatedAt: 100}},
            note: '<img src=x onerror=1>',
            contexts: [{text: 'A <tag>CON</tag> example.', capturedAt: 100}],
        });
        const dup1 = makeEntry({id: 'e-dup1', term: '.Attention'});
        const dup2 = makeEntry({id: 'e-dup2', term: 'attention'});
        const obs = buildObsidianMarkdownBundle([xssEntry, dup1, dup2], [], {includePrivateContext: true});
        expect(obs.notes[0].fileName).toBe('CON-note.md');
        expect(obs.notes[1].fileName).toBe('Attention.md');
        expect(obs.notes[2].fileName).toBe('attention-2.md');
        expect(obs.notes[0].content).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
        expect(obs.notes[0].content).toContain('&lt;img src=x onerror=1&gt;');
        expect(obs.notes[0].content).toContain('`/kɒn/\\`bad\\` line`');
        expect(obs.notes[0].content).not.toContain('<script>');
        expect(obs.notes[0].content).not.toContain('<b>');

        // HIGH #4 + MEDIUM #10: Single-pass BibTeX escaping (no double-escaping \textbackslash{}) + finite timestamps + Zotero Markdown escaping
        const trickyMat = makeMaterial({
            id: 'mat-tricky',
            title: 'Path C:\\dir\\{a}%$&_#~^ <script>x</script>\nLine2',
            createdAt: Number.NaN,
            lastReadAt: Number.POSITIVE_INFINITY,
            topics: ['<ai>\nml'],
            references: [
                {kind: 'note', id: 'n1', excerpt: '<quote>', note: '<note>'},
                {kind: 'vocabulary', id: 'e-xss'},
            ],
        });
        const bibtex = buildZoteroExport([trickyMat], [xssEntry], 'bibtex', {
            includePrivateContext: true,
            now: Date.UTC(2026, 6, 15),
        });
        expect(bibtex).toContain('title = {Path C:\\textbackslash{}dir\\textbackslash{}\\{a\\}\\%\\$\\&\\_\\#\\textasciitilde{}\\textasciicircum{} <script>x</script> Line2}');
        expect(bibtex).not.toContain('\\textbackslash\\{\\}');
        expect(bibtex).toContain('year = {2026}');
        expect(bibtex).toContain('month = {7}');

        const csl = JSON.parse(buildZoteroExport([trickyMat], [xssEntry], 'csl-json', {
            now: Date.UTC(2026, 6, 15),
        })) as Array<{issued: {'date-parts': number[][]}; accessed: {'date-parts': number[][]}}>;
        expect(csl[0].issued['date-parts']).toEqual([[2026, 7, 15]]);
        expect(csl[0].accessed['date-parts']).toEqual([[2026, 7, 15]]);

        const zoteroMd = buildZoteroExport([trickyMat], [xssEntry], 'markdown-notes', {includePrivateContext: true});
        expect(zoteroMd).not.toContain('<script>');
        expect(zoteroMd).not.toContain('<quote>');
        expect(zoteroMd).toContain('&lt;script&gt;x&lt;/script&gt; Line2');
        expect(zoteroMd).toContain('> &lt;quote&gt;');
        expect(zoteroMd).toContain('&lt;note&gt;');
    });
});
