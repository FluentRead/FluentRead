import {describe, expect, it} from 'vitest';
import type {PdfLayoutBlock} from '@/src/features/document-translation/core/pdfLayoutGeometry';
import {pdfStructuredListings} from '@/src/features/document-translation/core/pdfStructuredListings';

function block(y: number, text: string[], overrides: Partial<PdfLayoutBlock> = {}): PdfLayoutBlock {
    const box = {x: 42, y, width: 120, height: 10, fontFamily: 'monospace'};
    return {
        ...box, height: text.length * 10, source: text.join(' '), kind: 'text', column: 0,
        fontSize: 10, fontWeight: 400, lineHeight: 10, lineCount: text.length, textAlign: 'left',
        lines: text.map((line, i) => ({...box, y: y + i * 10, text: line})), ...overrides,
    };
}

describe('structured PDF listings', () => {
    const opening = block(50, ['{'], {kind: 'formula'});
    const fields = block(60, ['"name": "lounge",', '"temperature": -2.5e1']);
    const closing = block(80, ['}'], {kind: 'formula'});

    it('recognizes adjacent examples, wrapped strings and escaped quotes without merging their blocks', () => {
        const array = block(100, ['[', '{"title": "a \\"quoted\\"', 'value ]"},', '{"open": true, "tags": null}', ']']);
        const prose = block(150, ['Choose a name.']);
        const input = [opening, fields, closing, array, prose];
        expect([...pdfStructuredListings(input)]).toEqual(input.slice(0, 4));
        expect(fields.preserveSource).toBeUndefined();
    });

    it('does not protect quoted prose, an inline example, a single key or incomplete syntax', () => {
        for (const text of [
            ['Read this example:', '{', '"a": 1,', '"b": 2', '}'],
            ['{', '"hello": "world"', '}'],
            ['{', '"day": 1,', 'See the following section.', '"night": 2', '}'],
            ['{', '"day": {', '"night": 2', '}'],
            ['[', '"day": 1,', '"night": [2', ']'],
            ['{', '"day": 1,', '"night": 2', ']'],
        ]) expect(pdfStructuredListings([block(0, text)]).size).toBe(0);
    });

    it('stops at unrelated columns, gaps, reversed order, other fonts, captions and tables', () => {
        for (const change of [
            {column: 1}, {y: 100}, {y: 0}, {kind: 'caption'}, {kind: 'table'}, {lines: undefined},
            {lines: fields.lines!.map(line => ({...line, fontFamily: 'serif'}))},
        ] as Partial<PdfLayoutBlock>[]) {
            expect(pdfStructuredListings([opening, {...fields, ...change}, closing]).size).toBe(0);
        }
        const indented = {...closing, lines: closing.lines!.map(line => ({...line, x: 65}))};
        expect(pdfStructuredListings([opening, fields, indented]).size).toBe(0);
    });
});
