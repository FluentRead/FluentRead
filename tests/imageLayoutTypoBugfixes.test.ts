import {describe, expect, it} from 'vitest';
import {
    analyzePageLayoutIR,
    splitMultiLineParagraphBox,
} from '../src/features/image-translation/layout/pageLayoutTree';

function makeWhiteCanvas(width: number, height: number): Uint8ClampedArray {
    return new Uint8ClampedArray(width * height * 4).fill(255);
}

function paintRect(
    pixels: Uint8ClampedArray,
    width: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    rgb: readonly [number, number, number],
): void {
    for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
            const o = (y * width + x) * 4;
            pixels[o] = rgb[0];
            pixels[o + 1] = rgb[1];
            pixels[o + 2] = rgb[2];
            pixels[o + 3] = 255;
        }
    }
}

describe('pageLayoutTree bugfix regressions', () => {
    it('keeps quarterTurn lines isolated from horizontal stitching and vertical paragraph grouping', () => {
        const width = 260;
        const height = 160;
        const pixels = makeWhiteCanvas(width, height);
        // Two horizontally adjacent rotated labels and two vertically stacked rotated labels.
        paintRect(pixels, width, 20, 20, 60, 44, [20, 20, 20]);
        paintRect(pixels, width, 68, 20, 110, 44, [20, 20, 20]);
        paintRect(pixels, width, 20, 56, 80, 80, [20, 20, 20]);
        paintRect(pixels, width, 160, 56, 220, 80, [20, 20, 20]);

        const ir = analyzePageLayoutIR(pixels, width, height, [
            {text: 'RotLeft', bbox: {x0: 20, y0: 20, x1: 60, y1: 44}, quarterTurn: true},
            {text: 'RotRight', bbox: {x0: 68, y0: 20, x1: 110, y1: 44}},
            {text: 'RotTop', bbox: {x0: 20, y0: 56, x1: 80, y1: 80}, quarterTurn: true},
            {text: 'NormalRight', bbox: {x0: 160, y0: 56, x1: 220, y1: 80}},
        ]);

        expect(ir.paragraphs.map(p => p.text).sort()).toEqual(['NormalRight', 'RotLeft', 'RotRight', 'RotTop']);
    });

    it('keeps two adjacent quarterTurn labels separate during vertical grouping', () => {
        const width = 200;
        const height = 160;
        const pixels = makeWhiteCanvas(width, height);
        paintRect(pixels, width, 20, 20, 100, 44, [20, 20, 20]);
        paintRect(pixels, width, 20, 56, 100, 80, [20, 20, 20]);

        const ir = analyzePageLayoutIR(pixels, width, height, [
            {text: 'Q1', bbox: {x0: 20, y0: 20, x1: 100, y1: 44}},
            {text: 'Q2', bbox: {x0: 20, y0: 56, x1: 100, y1: 80}, quarterTurn: true},
        ]);

        expect(ir.paragraphs.map(p => p.text)).toEqual(['Q1', 'Q2']);
    });

    it('merges tight centered card dark+muted continuation without merging wide subtitle and source', () => {
        const width = 900;
        const height = 260;
        const pixels = makeWhiteCanvas(width, height);
        // Wide subtitle + source (gap=23px, width>0.35*900) must stay separate.
        paintRect(pixels, width, 80, 20, 820, 50, [31, 31, 31]);
        paintRect(pixels, width, 320, 73, 580, 92, [119, 119, 119]);
        // Narrow centered card: charcoal title + muted grey subtitle, gap=8px <= smallH*0.65.
        for (let x = 360; x < 510; x += 6) paintRect(pixels, width, x, 160, Math.min(510, x + 2), 180, [46, 46, 46]);
        paintRect(pixels, width, 508, 160, 510, 180, [46, 46, 46]);
        for (let x = 362; x < 508; x += 6) paintRect(pixels, width, x, 188, Math.min(508, x + 2), 206, [108, 108, 108]);
        paintRect(pixels, width, 506, 188, 508, 206, [108, 108, 108]);

        const ir = analyzePageLayoutIR(pixels, width, height, [
            {text: 'Could Launch Soon', bbox: {x0: 80, y0: 20, x1: 820, y1: 50}},
            {text: 'Source: Mark', bbox: {x0: 320, y0: 73, x1: 580, y1: 92}},
            {text: 'No touchscreen', bbox: {x0: 360, y0: 160, x1: 510, y1: 180}},
            {text: 'Expected', bbox: {x0: 362, y0: 188, x1: 508, y1: 206}},
        ]);

        expect(ir.paragraphs.map(p => p.text)).toEqual([
            'Could Launch Soon',
            'Source: Mark',
            'No touchscreen Expected',
        ]);
    });

    it('splits highlighted multi-line Vision paragraph boxes cleanly into single line boxes', () => {
        const width = 280;
        const height = 100;
        const pixels = makeWhiteCanvas(width, height);
        paintRect(pixels, width, 16, 10, 260, 42, [252, 252, 8]);
        for (let i = 0; i < 8; i += 1) {
            paintRect(pixels, width, 24 + i * 24, 16, 30 + i * 24, 36, [15, 15, 15]);
            paintRect(pixels, width, 24 + i * 24, 56, 30 + i * 24, 76, [15, 15, 15]);
        }

        const lines = splitMultiLineParagraphBox(pixels, width, height, {x0: 10, y0: 6, x1: 270, y1: 84});
        expect(lines).toHaveLength(2);
        expect(lines[0]).toEqual({x0: 10, y0: 16, x1: 270, y1: 36});
        expect(lines[1]).toEqual({x0: 10, y0: 56, x1: 270, y1: 76});
    });
});
