import {afterEach, describe, expect, it} from 'vitest';
import {defaultDictionaryWorkspace} from '@/src/core/config/dictionaryWorkspace';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {
    ANKI_TEMPLATE_FIELDS,
    escapeAnkiHtml,
    renderAnkiFields,
    renderAnkiTemplate,
    sanitizeAnkiRawHtml,
} from '@/src/features/selection-translation/dictionary/ankiTemplate';
import {
    buildAnkiDuplicateQuery,
    buildAnkiNoteFields,
    buildAnkiNoteOptions,
    checkCanAddAnkiNotes,
    findAnkiNotes,
    getAnkiNotesInfo,
    getAnkiRootDeckName,
    mergePreservedHighlights,
    openNoteInAnkiGui,
    sendAnkiCardWithOptions,
    sendDictionaryCardToAnki,
    updateAnkiNoteFields,
} from '@/src/features/selection-translation/dictionary/anki';

afterEach(() => {
    setRuntimeFetch(undefined);
});

describe('ankiTemplate', () => {
    it('exports all standard template field names and escapes HTML by default', () => {
        expect(ANKI_TEMPLATE_FIELDS).toEqual([
            'word',
            'reading',
            'definition',
            'sentence',
            'translation',
            'audio',
            'screenshot',
            'url',
            'title',
        ]);
        expect(escapeAnkiHtml(`<b>"Tom" & 'Jerry'</b>\r\nline2\nline3`)).toBe(
            '&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jerry&#39;&lt;/b&gt;<br>line2<br>line3',
        );
    });

    it('sanitizes dangerous markup while preserving safe media and formatting tags', () => {
        const raw = [
            '<script>alert(1)</script>',
            '<style>body{display:none}</style>',
            '<iframe src="https://evil.test"></iframe>',
            '<embed src="x.swf" />',
            '<img src="pic.png" onerror="alert(1)" onclick=\'x()\'>',
            '<a href="javascript:alert(1)">bad</a>',
            '<a href="data:text/html:evil">bad2</a>',
            '<a href="data:text/html,evil">bad3</a>',
            '<mark class="fr-hl">word</mark>[sound:word.mp3]',
        ].join('');
        const sanitized = sanitizeAnkiRawHtml(raw);
        expect(sanitized).not.toContain('<script');
        expect(sanitized).not.toContain('<style');
        expect(sanitized).not.toContain('<iframe');
        expect(sanitized).not.toContain('<embed');
        expect(sanitized).not.toContain('onerror');
        expect(sanitized).not.toContain('onclick');
        expect(sanitized).not.toContain('javascript:');
        expect(sanitized).not.toContain('data:text/html');
        expect(sanitized).toContain('<img src="pic.png">');
        expect(sanitized).toContain('<mark class="fr-hl">word</mark>[sound:word.mp3]');
    });

    it('renders all standard placeholders, raw sanitized opt-in, and conditional/inverted blocks', () => {
        const template = [
            '{{word}}',
            '{{#reading}} [{{reading}}]{{/reading}}',
            '{{^reading}} (no-reading){{/reading}}',
            ' | {{definition}}',
            ' | {{sentence}} -> {{translation}}',
            ' | {{{audio}}}{{{screenshot}}}',
            ' | {{title}} ({{url}})',
            ' | {{missing}} | {{{missingRaw}}}',
        ].join('');

        const rendered = renderAnkiTemplate(template, {
            word: '<猫>',
            reading: 'ねこ',
            definition: 'cat & kitten',
            sentence: '猫が好き',
            translation: 'I like cats',
            audio: '[sound:neko.mp3]<script>x()</script>',
            screenshot: '<img src="shot.png" onload="bad()">',
            url: 'https://example.com/?a=1&b=2',
            title: 'Example "Title"',
        });

        expect(rendered).toBe(
            '&lt;猫&gt; [ねこ] | cat &amp; kitten | 猫が好き -> I like cats | [sound:neko.mp3]<img src="shot.png"> | Example &quot;Title&quot; (https://example.com/?a=1&amp;b=2) |  | ',
        );

        expect(renderAnkiTemplate('{{#reading}}[{{reading}}]{{/reading}}{{^reading}}N/A{{/reading}}', {
            reading: '   ',
        })).toBe('N/A');
    });

    it('handles nested conditional blocks and preserves malformed or unclosed tags literally', () => {
        expect(renderAnkiTemplate('{{#word}}A{{#word}}B{{/word}}{{^word}}C{{/word}}D{{/word}}', {
            word: 'ok',
        })).toBe('ABD');
        expect(renderAnkiTemplate('{{#word}}{{^word}}X{{/word}}{{#word}}Y{{/word}}{{/word}}', {
            word: 'ok',
        })).toBe('Y');
        expect(renderAnkiTemplate('plain text only', {})).toBe('plain text only');
        expect(renderAnkiTemplate('start {{{unclosed', {})).toBe('start {{{unclosed');
        expect(renderAnkiTemplate('start {{unclosed', {})).toBe('start {{unclosed');
        expect(renderAnkiTemplate('{{{bad-key!}}} {{bad-key!}}', {})).toBe('{{{bad-key!}}} {{bad-key!}}');
        expect(renderAnkiTemplate('{{#word}}unclosed section', {word: 'ok'})).toBe('{{#word}}unclosed section');
        expect(renderAnkiTemplate('{{#word}}{{#word}}inner{{/word}}', {word: 'ok'})).toBe('{{#word}}inner');
    });

    it('renders multiple fields via renderAnkiFields', () => {
        expect(renderAnkiFields(
            {Front: '{{word}}', Back: '{{definition}}{{#sentence}}<br>{{sentence}}{{/sentence}}'},
            {word: 'hello', definition: 'greeting', sentence: 'hello world'},
        )).toEqual({
            Front: 'hello',
            Back: 'greeting<br>hello world',
        });
    });
});

describe('anki pre-flight dedup, overwrite, GUI browse and template wiring', () => {
    const settings = defaultDictionaryWorkspace().anki;

    it('computes root deck names, duplicate queries, note options, and preserved highlights', () => {
        expect(getAnkiRootDeckName('Default')).toBe('Default');
        expect(getAnkiRootDeckName('Japanese::Core::Vocab')).toBe('Japanese');

        expect(buildAnkiDuplicateQuery({deckName: 'Japanese::Core', fields: {}})).toBe('');
        expect(buildAnkiDuplicateQuery({deckName: 'Japanese::Core', fields: {Front: 'a "b"'}})).toBe('"front:a b"');
        expect(buildAnkiDuplicateQuery({deckName: 'Japanese::Core', fields: {Front: 'cat'}}, 'deck')).toBe('"deck:Japanese::Core" "front:cat"');
        expect(buildAnkiDuplicateQuery({deckName: 'Japanese::Core', fields: {Front: 'cat'}}, 'deck-root')).toBe('"deck:Japanese" "front:cat"');

        expect(buildAnkiNoteOptions('JP::Sub', 'prevent', 'collection')).toEqual({
            allowDuplicate: false,
            duplicateScope: 'collection',
        });
        expect(buildAnkiNoteOptions('JP::Sub', 'new', 'deck')).toEqual({
            allowDuplicate: true,
            duplicateScope: 'deck',
            duplicateScopeOptions: {deckName: 'JP::Sub', checkChildren: false},
        });
        expect(buildAnkiNoteOptions('JP::Sub', 'overwrite', 'deck-root')).toEqual({
            allowDuplicate: false,
            duplicateScope: 'deck',
            duplicateScopeOptions: {deckName: 'JP', checkChildren: true},
        });

        expect(buildAnkiNoteFields({front: 'word', back: 'def'}, settings)).toEqual({Front: 'word', Back: 'def'});
        expect(buildAnkiNoteFields({front: 'word', back: 'def'}, settings, {fieldTemplates: {}})).toEqual({Front: 'word', Back: 'def'});
        expect(buildAnkiNoteFields({front: 'word', back: 'def'}, settings, {
            fieldTemplates: {Expression: '{{word}}', Meaning: '{{definition}} - {{sentence}}'},
            templateContext: {sentence: 'A sentence'},
        })).toEqual({Expression: 'word', Meaning: 'def - A sentence'});

        expect(mergePreservedHighlights(
            '<mark class="hl">important</mark> and <mark></mark> and <mark>missing</mark> and <mark>already</mark>',
            'This is important and <mark>already</mark> text',
        )).toBe('This is <mark class="hl">important</mark> and <mark>already</mark> text');
    });

    it('validates AnkiConnect helper APIs: checkCanAddAnkiNotes, findAnkiNotes, getAnkiNotesInfo, updateAnkiNoteFields, openNoteInAnkiGui', async () => {
        const note = {
            deckName: 'Default',
            modelName: 'Basic',
            fields: {Front: 'word', Back: 'def'},
            options: {allowDuplicate: false},
            tags: ['FluentRead'],
        };

        setRuntimeFetch(async () => Response.json({
            error: null,
            result: [{canAdd: false, error: 'duplicate'}, {canAdd: true}],
        }));
        expect(await checkCanAddAnkiNotes([note, note], settings)).toEqual([
            {canAdd: false, error: 'duplicate'},
            {canAdd: true, error: null},
        ]);

        setRuntimeFetch(async () => Response.json({error: null, result: 'bad'}));
        await expect(checkCanAddAnkiNotes([note], settings)).rejects.toThrow('canAddNotesWithErrorDetail');
        setRuntimeFetch(async () => Response.json({error: null, result: [null]}));
        await expect(checkCanAddAnkiNotes([note], settings)).rejects.toThrow('entry');
        setRuntimeFetch(async () => Response.json({error: 500, result: null}));
        await expect(checkCanAddAnkiNotes([note], settings)).rejects.toThrow('AnkiConnect did not confirm');

        expect(await findAnkiNotes('   ', settings)).toEqual([]);
        setRuntimeFetch(async () => Response.json({error: null, result: [101, 102]}));
        expect(await findAnkiNotes('"front:word"', settings)).toEqual([101, 102]);
        setRuntimeFetch(async () => Response.json({error: null, result: ['bad']}));
        await expect(findAnkiNotes('"front:word"', settings)).rejects.toThrow('findNotes');

        expect(await getAnkiNotesInfo([], settings)).toEqual([]);
        setRuntimeFetch(async () => Response.json({
            error: null,
            result: [{noteId: 101, fields: {Front: {value: 'word', order: 0}}}, null, {noteId: 'bad'}],
        }));
        expect(await getAnkiNotesInfo([101], settings)).toEqual([
            {noteId: 101, fields: {Front: {value: 'word', order: 0}}},
        ]);
        setRuntimeFetch(async () => Response.json({error: null, result: {}}));
        await expect(getAnkiNotesInfo([101], settings)).rejects.toThrow('notesInfo');

        await expect(updateAnkiNoteFields(0, {Front: 'a'}, settings)).rejects.toThrow('Invalid Anki note ID');
        setRuntimeFetch(async () => Response.json({error: null, result: null}));
        await expect(updateAnkiNoteFields(101, {Front: 'a'}, settings)).resolves.toBeUndefined();

        await expect(openNoteInAnkiGui(-1, settings)).rejects.toThrow('Invalid Anki note ID');
        const browseBodies: Array<Record<string, unknown>> = [];
        setRuntimeFetch(async (_input, init) => {
            browseBodies.push(JSON.parse(String(init?.body)));
            return Response.json({error: null, result: [999]});
        });
        expect(await openNoteInAnkiGui(101, settings)).toEqual([999]);
        expect(browseBodies[0]).toEqual({action: 'guiBrowse', version: 6, params: {query: 'nid:101'}});

        setRuntimeFetch(async () => Response.json({error: null, result: 'bad'}));
        await expect(openNoteInAnkiGui(101, settings)).rejects.toThrow('guiBrowse');
    });

    it('handles prevent, new, and overwrite duplicate behaviors with pre-flight checks and templates', async () => {
        // 1. prevent + canAdd: true -> adds note
        const preventAddActions: string[] = [];
        setRuntimeFetch(async (_input, init) => {
            const req = JSON.parse(String(init?.body)) as {action: string};
            preventAddActions.push(req.action);
            if (req.action === 'canAddNotesWithErrorDetail') {
                return Response.json({error: null, result: [{canAdd: true, error: null}]});
            }
            return Response.json({error: null, result: 7001});
        });
        expect(await sendAnkiCardWithOptions({front: 'hello', back: 'world'}, settings)).toEqual({
            noteId: 7001,
            status: 'added',
            duplicateNoteIds: [],
            error: null,
        });
        expect(preventAddActions).toEqual(['canAddNotesWithErrorDetail', 'addNote']);

        // 2. prevent + canAdd: false -> returns duplicateNoteIds without adding
        setRuntimeFetch(async (_input, init) => {
            const req = JSON.parse(String(init?.body)) as {action: string};
            if (req.action === 'canAddNotesWithErrorDetail') {
                return Response.json({error: null, result: [{canAdd: false, error: 'cannot create note because it is a duplicate'}]});
            }
            return Response.json({error: null, result: [555, 556]});
        });
        expect(await sendAnkiCardWithOptions({front: 'hello', back: 'world'}, settings, {
            duplicateBehavior: 'prevent',
            duplicateScope: 'deck-root',
        })).toEqual({
            noteId: null,
            status: 'duplicate',
            duplicateNoteIds: [555, 556],
            error: 'cannot create note because it is a duplicate',
        });

        // 3. new -> skips pre-flight by default and sets allowDuplicate: true
        const newBodies: Array<Record<string, unknown>> = [];
        setRuntimeFetch(async (_input, init) => {
            newBodies.push(JSON.parse(String(init?.body)));
            return Response.json({error: null, result: 7002});
        });
        expect(await sendAnkiCardWithOptions({front: 'hello', back: 'world'}, settings, {
            duplicateBehavior: 'new',
            duplicateScope: 'deck',
            tags: ['FluentRead', 'Custom'],
            fieldTemplates: {Front: '{{word}}', Back: '{{definition}} {{#reading}}({{reading}}){{/reading}}'},
            templateContext: {reading: 'he-lo'},
        })).toEqual({
            noteId: 7002,
            status: 'added',
            duplicateNoteIds: [],
            error: null,
        });
        expect(newBodies).toHaveLength(1);
        expect(newBodies[0]).toMatchObject({
            action: 'addNote',
            params: {
                note: {
                    fields: {Front: 'hello', Back: 'world (he-lo)'},
                    options: {allowDuplicate: true, duplicateScope: 'deck'},
                    tags: ['FluentRead', 'Custom'],
                },
            },
        });

        // 4. new + explicit preFlight: true rejecting
        setRuntimeFetch(async (_input, init) => {
            const req = JSON.parse(String(init?.body)) as {action: string};
            if (req.action === 'canAddNotesWithErrorDetail') {
                return Response.json({error: null, result: [{canAdd: false, error: 'model not found'}]});
            }
            return Response.json({error: null, result: []});
        });
        expect(await sendAnkiCardWithOptions({front: 'a', back: 'b'}, settings, {
            duplicateBehavior: 'new',
            preFlight: true,
        })).toEqual({
            noteId: null,
            status: 'duplicate',
            duplicateNoteIds: [],
            error: 'model not found',
        });
    });

    it('supports overwrite mode with and without highlight preservation and handles error paths', async () => {
        // 1. overwrite + preserveHighlights: true (with existing highlight + field missing in existing note)
        const updatedPayloads: Array<Record<string, unknown>> = [];
        setRuntimeFetch(async (_input, init) => {
            const req = JSON.parse(String(init?.body)) as {action: string; params: Record<string, unknown>};
            if (req.action === 'canAddNotesWithErrorDetail') {
                return Response.json({error: null, result: [{canAdd: false, error: 'duplicate'}]});
            }
            if (req.action === 'findNotes') {
                return Response.json({error: null, result: [888]});
            }
            if (req.action === 'notesInfo') {
                return Response.json({
                    error: null,
                    result: [{
                        noteId: 888,
                        fields: {
                            Front: {value: 'hello', order: 0},
                            Back: {value: 'A <mark class="hl">key</mark> meaning', order: 1},
                        },
                    }],
                });
            }
            updatedPayloads.push(req.params);
            return Response.json({error: null, result: null});
        });

        expect(await sendAnkiCardWithOptions({front: 'hello', back: 'A key meaning'}, settings, {
            duplicateBehavior: 'overwrite',
            preserveHighlights: true,
            fieldTemplates: {Front: '{{word}}', Back: '{{definition}}', Extra: '{{title}}'},
            templateContext: {title: 'Doc'},
        })).toEqual({
            noteId: 888,
            status: 'updated',
            duplicateNoteIds: [888],
            error: null,
        });
        expect(updatedPayloads[0]).toEqual({
            note: {
                id: 888,
                fields: {
                    Front: 'hello',
                    Back: 'A <mark class="hl">key</mark> meaning',
                    Extra: 'Doc',
                },
            },
        });

        // 2. overwrite + preserveHighlights: true when notesInfo returns empty
        setRuntimeFetch(async (_input, init) => {
            const req = JSON.parse(String(init?.body)) as {action: string};
            if (req.action === 'canAddNotesWithErrorDetail') return Response.json({error: null, result: [{canAdd: false, error: 'dup'}]});
            if (req.action === 'findNotes') return Response.json({error: null, result: [889]});
            if (req.action === 'notesInfo') return Response.json({error: null, result: []});
            return Response.json({error: null, result: null});
        });
        expect(await sendAnkiCardWithOptions({front: 'hello', back: 'new def'}, settings, {
            duplicateBehavior: 'overwrite',
            preserveHighlights: true,
        })).toEqual({noteId: 889, status: 'updated', duplicateNoteIds: [889], error: null});

        // 3. overwrite + preserveHighlights: false
        setRuntimeFetch(async (_input, init) => {
            const req = JSON.parse(String(init?.body)) as {action: string};
            if (req.action === 'canAddNotesWithErrorDetail') return Response.json({error: null, result: [{canAdd: false, error: 'dup'}]});
            if (req.action === 'findNotes') return Response.json({error: null, result: [890]});
            return Response.json({error: null, result: null});
        });
        expect(await sendAnkiCardWithOptions({front: 'hello', back: 'def'}, settings, {
            duplicateBehavior: 'overwrite',
        })).toEqual({noteId: 890, status: 'updated', duplicateNoteIds: [890], error: null});

        // 4. overwrite when findNotes returns [] -> throws (with error string and with null error)
        for (const errVal of ['duplicate', null]) {
            setRuntimeFetch(async (_input, init) => {
                const req = JSON.parse(String(init?.body)) as {action: string};
                if (req.action === 'canAddNotesWithErrorDetail') return Response.json({error: null, result: [{canAdd: false, error: errVal}]});
                return Response.json({error: null, result: []});
            });
            await expect(sendAnkiCardWithOptions({front: 'hello', back: 'def'}, settings, {
                duplicateBehavior: 'overwrite',
            })).rejects.toThrow();
        }

        // 5. invalid card & unconfirmed addNote
        await expect(sendAnkiCardWithOptions({front: '', back: 'def'}, settings)).rejects.toThrow('Invalid Anki card');
        await expect(sendAnkiCardWithOptions({front: 'a', back: 'x'.repeat(65537)}, settings)).rejects.toThrow('Invalid Anki card');
        setRuntimeFetch(async () => Response.json({error: null, result: 'not-a-number'}));
        await expect(sendAnkiCardWithOptions({front: 'a', back: 'b'}, settings, {duplicateBehavior: 'new'})).rejects.toThrow('AnkiConnect did not confirm');
    });

    it('preserves sendDictionaryCardToAnki backwards compatibility and supports optional options', async () => {
        setRuntimeFetch(async (_input, init) => {
            const req = JSON.parse(String(init?.body)) as {action: string};
            if (req.action === 'canAddNotesWithErrorDetail') return Response.json({error: null, result: [{canAdd: true, error: null}]});
            return Response.json({error: null, result: 9001});
        });
        expect(await sendDictionaryCardToAnki({front: 'a', back: 'b'}, settings, {duplicateBehavior: 'prevent'})).toBe(9001);

        for (const errVal of ['duplicate note', null]) {
            setRuntimeFetch(async (_input, init) => {
                const req = JSON.parse(String(init?.body)) as {action: string};
                if (req.action === 'canAddNotesWithErrorDetail') return Response.json({error: null, result: [{canAdd: false, error: errVal}]});
                return Response.json({error: null, result: [1]});
            });
            await expect(sendDictionaryCardToAnki({front: 'a', back: 'b'}, settings, {duplicateBehavior: 'prevent'})).rejects.toThrow();
        }
    });
});
