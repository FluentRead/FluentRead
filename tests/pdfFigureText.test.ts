import {describe, expect, it} from 'vitest';
import {
    findStructuredFigureLabelIndexes,
    isTranslatableFigureText,
    splitVectorFigureLine,
} from '@/src/features/document-translation/core/pdfFigureText';
import type {LayoutLine, PdfGraphicsShape, PdfLayoutAtom} from '@/src/features/document-translation/core/pdfLayoutGeometry';

function makeAtom(text: string, x: number, baseline: number, width: number, fontSize = 4.2): PdfLayoutAtom {
    return {
        text,
        x,
        y: baseline - fontSize * 0.8,
        width,
        height: fontSize,
        baseline,
        fontSize,
        fontFamily: 'sans-serif',
    };
}

describe('pdfFigureText structured tables, flowchart nodes, and stacked bubble de-interleaving', () => {
    it('allows natural-language single-word labels only inside structured figure tables or flowchart nodes while protecting brands, code and ticks', () => {
        // Default context remains strict so generic chart/diagram tests stay backwards-compatible.
        expect(isTranslatableFigureText('Latency', 6)).toBe(false);
        expect(isTranslatableFigureText('Expense', 5.64)).toBe(false);
        expect(isTranslatableFigureText('Normalization', 4.92)).toBe(false);

        const ctx = {structuredFigureLabel: true};
        // Figure 1(b) & 1(d) natural-language labels
        for (const word of ['Expense', 'Efficiency', 'Generalizability', 'Human', 'Classifier', 'Most', 'High', 'Low', 'Metric-Based', 'Normalization']) {
            expect(isTranslatableFigureText(word, 4.92, ctx)).toBe(true);
        }
        // Brands, code/snake_case identifiers, acronyms, and ticks stay protected.
        for (const protectedText of ['D-Bot', 'inactive_memory', 'process_blocked', '27%', '1469304832', 'CPU', 'GPU', 'MLP', 'S3-express', 'MinIO', 'LiquidCache', 'Q10']) {
            expect(isTranslatableFigureText(protectedText, 5.64, ctx)).toBe(false);
        }
    });

    it('detects Figure 1(b) embedded table cells and Figure 1(d) Normalization node while ignoring standalone single-word diagram boxes', () => {
        const fig1 = {id: 'figure-1'};
        const singleBox = {id: 'figure-solo'};
        const items = [
            // Row 0 of Figure 1(b)
            {x: 418.21, y: 178.94, width: 46.42, height: 6.57, source: 'Criteria \\ Method', fontSize: 5.88, region: fig1, translatable: true},
            {x: 472.47, y: 178.94, width: 19.94, height: 6.57, source: 'Human', fontSize: 5.88, region: fig1, translatable: false},
            {x: 501.49, y: 178.94, width: 26.49, height: 6.57, source: 'Classifier', fontSize: 5.88, region: fig1, translatable: false},
            {x: 537.63, y: 178.94, width: 16.01, height: 6.57, source: 'D-Bot', fontSize: 5.88, region: fig1, translatable: false},
            // Row 1
            {x: 416.79, y: 191.33, width: 49.26, height: 6.3, source: 'Supported Anomaly', fontSize: 5.64, region: fig1, translatable: true},
            {x: 476.07, y: 191.16, width: 12.75, height: 6.57, source: 'Most', fontSize: 5.88, region: fig1, translatable: false},
            {x: 498.11, y: 191.33, width: 33.24, height: 6.3, source: 'Metric-Based', fontSize: 5.64, region: fig1, translatable: false},
            {x: 539.26, y: 191.16, width: 12.75, height: 6.57, source: 'Most', fontSize: 5.88, region: fig1, translatable: false},
            // Row 2
            {x: 430.44, y: 203.55, width: 21.96, height: 6.3, source: 'Expense', fontSize: 5.64, region: fig1, translatable: false},
            {x: 476.39, y: 203.39, width: 12.1, height: 6.57, source: 'High', fontSize: 5.88, region: fig1, translatable: false},
            {x: 509.34, y: 203.39, width: 10.79, height: 6.57, source: 'Low', fontSize: 5.88, region: fig1, translatable: false},
            {x: 540.24, y: 203.39, width: 10.79, height: 6.57, source: 'Low', fontSize: 5.88, region: fig1, translatable: false},
            // Row 3
            {x: 429.39, y: 215.77, width: 24.05, height: 6.3, source: 'Efficiency', fontSize: 5.64, region: fig1, translatable: false},
            {x: 477.26, y: 215.77, width: 10.35, height: 6.3, source: 'Low', fontSize: 5.64, region: fig1, translatable: false},
            {x: 508.68, y: 215.61, width: 12.1, height: 6.57, source: 'High', fontSize: 5.88, region: fig1, translatable: false},
            {x: 539.58, y: 215.61, width: 12.1, height: 6.57, source: 'High', fontSize: 5.88, region: fig1, translatable: false},
            // Row 4
            {x: 422.13, y: 228, width: 38.58, height: 6.3, source: 'Generalizability', fontSize: 5.64, region: fig1, translatable: false},
            {x: 476.64, y: 228, width: 11.61, height: 6.3, source: 'High', fontSize: 5.64, region: fig1, translatable: false},
            {x: 509.34, y: 227.83, width: 10.79, height: 6.57, source: 'Low', fontSize: 5.88, region: fig1, translatable: false},
            {x: 539.58, y: 227.83, width: 12.1, height: 6.57, source: 'High', fontSize: 5.88, region: fig1, translatable: false},
            // Figure 1(d) flowchart nodes & protected labels
            {x: 476.76, y: 254.63, width: 66.43, height: 7.97, source: 'Fixed Numeric Metrics', fontSize: 6.53, region: fig1, translatable: true},
            {x: 458.64, y: 265.17, width: 33.18, height: 5.63, source: 'inactive_memory', fontSize: 4.62, region: fig1, translatable: false},
            {x: 469.18, y: 271.8, width: 23, height: 5.05, source: '1469304832', fontSize: 4.14, region: fig1, translatable: false},
            {x: 496.26, y: 280.01, width: 30.17, height: 6.01, source: 'Normalization', fontSize: 4.92, region: fig1, translatable: false},
            {x: 472.28, y: 288.98, width: 77.85, height: 13.46, source: 'Classifier (E.g., Decision Tree, MLP, RNN)', fontSize: 5.52, region: fig1, translatable: true},
            // Standalone diagram box (like sample.pdf Parse/Translate/Render)
            {x: 340.1, y: 218.26, width: 21.79, height: 8, source: 'Parse', fontSize: 8, region: singleBox, translatable: false},
            // Item without region is ignored
            {x: 10, y: 10, width: 20, height: 8, source: 'Human', fontSize: 6, translatable: false},
        ];

        const graphics: PdfGraphicsShape[] = [{kind: 'path', x: 494, y: 279, width: 35, height: 8}];
        const matched = findStructuredFigureLabelIndexes(items, graphics);
        const matchedSources = [...matched].map(idx => items[idx].source);

        for (const expected of ['Human', 'Classifier', 'Most', 'Metric-Based', 'High', 'Low', 'Expense', 'Efficiency', 'Generalizability', 'Normalization']) {
            expect(matchedSources).toContain(expected);
        }
        expect(matchedSources).not.toContain('D-Bot');
        expect(matchedSources).not.toContain('inactive_memory');
        expect(matchedSources).not.toContain('1469304832');
        expect(matchedSources).not.toContain('Parse');
    });

    it('ignores non-grid pairs and isolated unaligned single words inside figures', () => {
        const fig = {id: 'figure-mixed'};
        const items = [
            // Two rows with only 1 aligned column -> not a table grid
            {x: 100, y: 100, width: 20, height: 6, source: 'Alpha', fontSize: 5, region: fig, translatable: false},
            {x: 200, y: 100, width: 20, height: 6, source: 'Beta', fontSize: 5, region: fig, translatable: false},
            {x: 100, y: 112, width: 20, height: 6, source: 'Gamma', fontSize: 5, region: fig, translatable: false},
            {x: 260, y: 112, width: 20, height: 6, source: 'Delta', fontSize: 5, region: fig, translatable: false},
            // Far-away row (> 3.5 * fontSize) with different font size
            {x: 100, y: 160, width: 20, height: 9, source: 'Big', fontSize: 9, region: fig, translatable: false},
            {x: 200, y: 160, width: 20, height: 9, source: 'Word', fontSize: 9, region: fig, translatable: false},
            // Two translatable peers far away from a standalone single word
            {x: 10, y: 10, width: 40, height: 6, source: 'Top left title', fontSize: 5, region: fig, translatable: true},
            {x: 10, y: 200, width: 40, height: 6, source: 'Bottom left title', fontSize: 5, region: fig, translatable: true},
            {x: 300, y: 120, width: 20, height: 6, source: 'Alone', fontSize: 5, region: fig, translatable: false},
            // A 2x2 grid with only 3 valid non-brand cells still qualifies as a 4-cell table grid
            // while skipping invalid/protected cell tokens.
            {x: 400, y: 100, width: 20, height: 6, source: 'D-Bot', fontSize: 5, region: fig, translatable: false},
            {x: 440, y: 100, width: 20, height: 6, source: 'High', fontSize: 5, region: fig, translatable: false},
            {x: 400, y: 112, width: 20, height: 6, source: 'Expense', fontSize: 5, region: fig, translatable: false},
            {x: 440, y: 112, width: 20, height: 6, source: 'Low', fontSize: 5, region: fig, translatable: false},
            // Row far away (> 3.5 * fontSize) with same font size
            {x: 400, y: 150, width: 20, height: 6, source: 'Distant', fontSize: 5, region: fig, translatable: false},
            {x: 440, y: 150, width: 20, height: 6, source: 'Pair', fontSize: 5, region: fig, translatable: false},
            // Unboxed single word aligned with a translatable peer (covered by alignedFlowNode branch)
            {x: 20, y: 20, width: 20, height: 6, source: 'Step', fontSize: 5, region: fig, translatable: false},
            // Protected single word aligned with a translatable peer (rejected by structured check)
            {x: 10, y: 190, width: 20, height: 6, source: '1469304832', fontSize: 5, region: fig, translatable: false},
        ];
        const matched = findStructuredFigureLabelIndexes(items, []);
        const matchedSources = [...matched].map(idx => items[idx].source);
        expect(matchedSources).toEqual(expect.arrayContaining(['High', 'Expense', 'Low', 'Step']));
        expect(matchedSources).not.toContain('Alpha');
        expect(matchedSources).not.toContain('Alone');
        expect(matchedSources).not.toContain('D-Bot');
        expect(matchedSources).not.toContain('Distant');
        expect(matchedSources).not.toContain('1469304832');
    });

    it('detects a boxed single word even when not center-aligned with a peer', () => {
        const fig = {id: 'figure-boxed'};
        const items = [
            {x: 10, y: 10, width: 50, height: 6, source: 'First node label', fontSize: 5, region: fig, translatable: true},
            {x: 200, y: 10, width: 50, height: 6, source: 'Second node label', fontSize: 5, region: fig, translatable: true},
            {x: 110, y: 90, width: 30, height: 6, source: 'Normalization', fontSize: 5, region: fig, translatable: false},
        ];
        const matched = findStructuredFigureLabelIndexes(items, [
            {kind: 'path', x: 108, y: 88, width: 34, height: 10},
        ]);
        expect([...matched].map(idx => items[idx].source)).toEqual(['Normalization']);
    });

    it('splits stacked Figure 1(c) bubble runs by baseline top-to-bottom instead of scrambling by X', () => {
        const bubbleLine: LayoutLine = {
            x: 387.6,
            y: 307.58,
            width: 39.41,
            height: 10.06,
            baseline: 314.1,
            fontSize: 4.11,
            fontFamily: 'sans-serif',
            text: '60% cpu timeOne query took up. It may',
            runs: [
                makeAtom('60% cpu time', 387.6, 316.66, 25.86, 4.11),
                makeAtom('One query took up', 389.97, 311.61, 34.67, 4.11),
                makeAtom('. It may', 413.46, 316.66, 13.55, 4.11),
            ],
        };
        const split = splitVectorFigureLine(bubbleLine, []);
        expect(split.map(entry => entry.text)).toEqual([
            'One query took up',
            '60% cpu time. It may',
        ]);
    });
});
