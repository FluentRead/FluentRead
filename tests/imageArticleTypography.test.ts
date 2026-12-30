import {describe, expect, it, vi} from 'vitest';
import type {ImageBox, ImageRgb, LayoutParagraph, PageLayoutIR} from '@/src/features/image-translation/core/sceneIr';
import {
    ARTICLE_BODY_LEADING_DEFAULT,
    ARTICLE_BODY_LEADING_MAX,
    ARTICLE_BODY_LEADING_MIN,
    harmonizeRenderedBodyTypography,
} from '@/src/features/image-translation/rendering/harmonization';
import {
    layoutImageTextSecant,
    tokenizeForImageWrap,
} from '@/src/features/image-translation/rendering/typography';
import {buildImageRenderPlan} from '@/src/features/image-translation/rendering/renderPlan';
import {drawSingleRenderTextBlock} from '@/src/features/image-translation/rendering/textBlockDraw';

const WHITE: ImageRgb = [255, 255, 255];
const BLACK: ImageRgb = [20, 22, 26];
const BLUE_PILL: ImageRgb = [37, 99, 235];
const YELLOW_HL: ImageRgb = [252, 252, 8];

function createMeasureCtx(charWidthRatio = 0.55): CanvasRenderingContext2D {
    let font = '400 16px sans-serif';
    const currentSize = () => {
        const match = /(\d+(?:\.\d+)?)px/u.exec(font);
        return match ? Number(match[1]) : 16;
    };
    return {
        get font() { return font; },
        set font(value: string) { font = value; },
        direction: 'ltr',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        measureText(text: string) {
            const size = currentSize();
            let width = 0;
            for (const ch of text) {
                width += /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/u.test(ch) ? size : size * charWidthRatio;
            }
            return {
                width,
                actualBoundingBoxLeft: 0,
                actualBoundingBoxRight: width,
                actualBoundingBoxAscent: size * 0.78,
                actualBoundingBoxDescent: size * 0.22,
            } as TextMetrics;
        },
    } as unknown as CanvasRenderingContext2D;
}

function makeParagraph(id: number, bbox: ImageBox, overrides: Partial<LayoutParagraph> = {}): LayoutParagraph {
    return {
        id,
        text: `source-${id}`,
        bbox,
        rawBox: bbox,
        lineIds: [id],
        sourceBoxes: [bbox],
        primaryBg: WHITE,
        inkColor: BLACK,
        xHeight: 16,
        capHeight: 20,
        baselinePitch: 0,
        fontWeight: 400,
        fontStyle: 'sans',
        align: 'left',
        columnId: 0,
        ...overrides,
    };
}

function makeArticleIr(width: number, height: number, paragraphs: readonly LayoutParagraph[], overrides: Partial<PageLayoutIR['articleLayout']> = {}): PageLayoutIR {
    return {
        width,
        height,
        isOpaquePage: true,
        lines: [],
        paragraphs,
        columns: [{
            id: 0,
            bbox: {x0: 60, y0: 0, x1: width - 40, y1: height},
            paragraphIds: paragraphs.map(p => p.id),
            depth: 0,
            splitAxis: 'leaf',
        }],
        articleLayout: {
            isArticle: true,
            dominantColumnId: 0,
            columnLeftX: 60,
            columnRightX: width - 60,
            bodyParagraphIds: paragraphs.filter(p => p.semanticRole === 'body').map(p => p.id),
            bodyXHeight: 14,
            bodyBaselinePitch: 26,
            ...overrides,
        },
    };
}

describe('typography natural prose flow and smart slash wrapping', () => {
    it('splits long slash-delimited URLs and filesystem paths cleanly without inserting spaces', () => {
        expect(tokenizeForImageWrap('/private/var/db/accessoryupdater/uarpd/assets')).toEqual([
            '/private/',
            'var/',
            'db/',
            'accessoryupdater/',
            'uarpd/',
            'assets',
        ]);

        expect(tokenizeForImageWrap('https://mesu.apple.com/assets/com_apple_MobileAsset_UARP_A3064.xml')).toEqual([
            'https://',
            'mesu.apple.com/',
            'assets/',
            'com_apple_MobileAsset_UARP_A3064.xml',
        ]);

        // Trailing slash produces no empty trailing segment.
        expect(tokenizeForImageWrap('/private/var/db/accessoryupdater/uarpd/')).toEqual([
            '/private/',
            'var/',
            'db/',
            'accessoryupdater/',
            'uarpd/',
        ]);

        // Short paths and slash-free tokens stay unsplit.
        expect(tokenizeForImageWrap('/usr/bin/env')).toEqual(['/usr/bin/env']);
        expect(tokenizeForImageWrap('superlongtokenwithoutanyslashcharacter')).toEqual(['superlongtokenwithoutanyslashcharacter']);
    });

    it('keeps long paths intact when they fit and wraps at slash boundaries without spaces when narrow', () => {
        const ctx = createMeasureCtx(0.55);
        const path = '/private/var/db/accessoryupdater/uarpd/assets';

        const wide = layoutImageTextSecant(ctx, {
            text: path,
            width: 700,
            height: 40,
            maxFontSize: 18,
            fontFamily: 'sans-serif',
            isBodyText: true,
            align: 'left',
        });
        expect(wide.lines).toEqual([path]);

        const narrow = layoutImageTextSecant(ctx, {
            text: path,
            width: 240,
            height: 80,
            maxFontSize: 18,
            fontFamily: 'sans-serif',
            isBodyText: true,
            align: 'left',
        });
        expect(narrow.lines.length).toBeGreaterThanOrEqual(2);
        expect(narrow.lines.join('')).toBe(path);
        expect(narrow.lines[0].endsWith('/')).toBe(true);
    });

    it('wraps left-aligned body prose naturally across full line width while still balancing centered body and labels', () => {
        const ctx = createMeasureCtx(0.55);
        const prose = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi';

        const naturalLeft = layoutImageTextSecant(ctx, {
            text: prose,
            width: 320,
            height: 90,
            maxFontSize: 16,
            fontFamily: 'sans-serif',
            isBodyText: true,
            align: 'left',
        });
        const forcedBalanced = layoutImageTextSecant(ctx, {
            text: prose,
            width: 320,
            height: 90,
            maxFontSize: 16,
            fontFamily: 'sans-serif',
            isBodyText: true,
            align: 'left',
            balanceLines: true,
        });
        const centeredBody = layoutImageTextSecant(ctx, {
            text: prose,
            width: 320,
            height: 90,
            maxFontSize: 16,
            fontFamily: 'sans-serif',
            isBodyText: true,
            align: 'center',
        });

        expect(naturalLeft.lines.length).toBeGreaterThanOrEqual(2);
        expect(naturalLeft.lines[0].length).toBeGreaterThanOrEqual(forcedBalanced.lines[0].length);
        expect(centeredBody.lines).toEqual(forcedBalanced.lines);
    });
});

describe('harmonizeRenderedBodyTypography', () => {
    it('handles empty/invalid input, rejects cramped outliers, clamps leading 1.34-1.42x, and unifies nearby ink colors', () => {
        expect(harmonizeRenderedBodyTypography([])).toBeUndefined();
        expect(harmonizeRenderedBodyTypography([
            {id: 0, fontSize: 0, lineHeight: 0, inkColor: BLACK, rowCount: 1, lineCount: 1, boxHeight: 20},
        ])).toBeUndefined();

        // 3 normal multi-line blocks (~18px) + 1 cramped outlier (11px < 18 * 0.8) + similar dark inks.
        const robust = harmonizeRenderedBodyTypography([
            {id: 0, fontSize: 11, lineHeight: 15, inkColor: [18, 20, 24], rowCount: 2, lineCount: 2, boxHeight: 32},
            {id: 1, fontSize: 18, lineHeight: 25, inkColor: [24, 26, 30], rowCount: 3, lineCount: 3, boxHeight: 90},
            {id: 2, fontSize: 18.5, lineHeight: 26, inkColor: [30, 32, 36], rowCount: 2, lineCount: 2, boxHeight: 60},
            {id: 3, fontSize: 17.5, lineHeight: 24.5, inkColor: [22, 24, 28], rowCount: 2, lineCount: 2, boxHeight: 60},
        ], 10);
        expect(robust).toBeDefined();
        expect(robust!.fontSize).toBeGreaterThanOrEqual(17);
        expect(robust!.lineHeight / robust!.fontSize).toBeGreaterThanOrEqual(ARTICLE_BODY_LEADING_MIN);
        expect(robust!.lineHeight / robust!.fontSize).toBeLessThanOrEqual(ARTICLE_BODY_LEADING_MAX);
        expect(robust!.inkColor).toEqual([24, 26, 30]);

        // Tight boxHeight clamps leading down toward 1.34x minimum, and divergent inks skip unification.
        const tightDivergent = harmonizeRenderedBodyTypography([
            {id: 0, fontSize: 18, lineHeight: 25.5, inkColor: [10, 10, 10], rowCount: 2, lineCount: 2, boxHeight: 40},
            {id: 1, fontSize: 18, lineHeight: 25.5, inkColor: [120, 120, 120], rowCount: 2, lineCount: 2, boxHeight: 0},
        ], 10);
        expect(tightDivergent!.lineHeight / tightDivergent!.fontSize).toBeCloseTo(ARTICLE_BODY_LEADING_MIN, 4);
        expect(tightDivergent!.inkColor).toBeUndefined();

        // Single-line-only pool uses ARTICLE_BODY_LEADING_DEFAULT and honors minFontSize floor.
        const singleOnly = harmonizeRenderedBodyTypography([
            {id: 0, fontSize: 8, lineHeight: 0, inkColor: BLACK, rowCount: 1, lineCount: 1, boxHeight: 14},
            {id: 1, fontSize: 9, lineHeight: 0, inkColor: BLACK, rowCount: 1, lineCount: 1, boxHeight: 14},
        ], 10);
        expect(singleOnly!.fontSize).toBe(10);
        expect(singleOnly!.lineHeight / singleOnly!.fontSize).toBeCloseTo(ARTICLE_BODY_LEADING_DEFAULT, 4);
    });
});

describe('renderPlan article typography, badge padding, breathing room, and top alignment', () => {
    it('expands single-line body & inline continuations, snaps column edges, harmonizes pass-2 body typography, pads badges, and top-anchors multi-line body', async () => {
        const ctx = createMeasureCtx(0.55);
        const width = 800;
        const height = 460;

        const paragraphs: LayoutParagraph[] = [
            // Badge pill with generous containerBox + matching vectorErase spilling outside rounded edge.
            makeParagraph(0, {x0: 72, y0: 26, x1: 158, y1: 42}, {
                text: 'Discussion',
                primaryBg: BLUE_PILL,
                inkColor: WHITE,
                align: 'center',
                isBadgeContainer: true,
                containerBox: {x0: 60, y0: 20, x1: 170, y1: 48},
                semanticRole: 'badge',
            }),
            // Multi-line body paragraph 1 (slightly offset x0=63 -> snaps to columnLeftX=60, slightly darker ink).
            makeParagraph(1, {x0: 63, y0: 74, x1: 740, y1: 148}, {
                text: 'Got AirPods Pro 3 on Dec 24 and storage dropped rapidly.',
                sourceBoxes: [{x0: 63, y0: 74, x1: 740, y1: 92}, {x0: 63, y0: 100, x1: 720, y1: 118}, {x0: 63, y0: 126, x1: 680, y1: 144}],
                baselinePitch: 26,
                inkColor: [18, 20, 24],
                semanticRole: 'body',
            }),
            // Multi-line body paragraph 2 (slightly lighter ink within <= 28 diff).
            makeParagraph(2, {x0: 60, y0: 168, x1: 740, y1: 224}, {
                text: 'Cleanup cannot keep up so system data keeps piling up every single time.',
                sourceBoxes: [{x0: 60, y0: 168, x1: 740, y1: 186}, {x0: 60, y0: 194, x1: 700, y1: 212}],
                baselinePitch: 26,
                inkColor: [34, 36, 40],
                semanticRole: 'body',
            }),
            // Single-line body lead-in with tight vertical box (expands symmetrically using bodyBaselinePitch).
            makeParagraph(3, {x0: 60, y0: 256, x1: 420, y1: 270}, {
                text: "You can check the catalog yourself, it's public:",
                xHeight: 14,
                capHeight: 18,
                baselinePitch: 0,
                inkColor: [24, 26, 30],
                semanticRole: 'body',
            }),
            // Inline continuation after 'ml': x0 stays locked, x1 expands cleanly up to columnRightX (740), height expands.
            makeParagraph(4, {x0: 108, y0: 300, x1: 540, y1: 314}, {
                text: 'Still wrong as of today.',
                xHeight: 14,
                capHeight: 18,
                hasLeftInlineSibling: true,
                inkColor: [20, 22, 26],
                semanticRole: 'inline-continuation',
            }),
            // Right-side obstacle on a separate test row or below inline continuation.
            makeParagraph(5, {x0: 60, y0: 350, x1: 380, y1: 368}, {
                text: 'Title-like heading',
                xHeight: 22,
                capHeight: 26,
                fontWeight: 700,
                semanticRole: 'heading',
            }),
        ];

        const ir = makeArticleIr(width, height, paragraphs);
        const plan = await buildImageRenderPlan({
            layout: ir,
            repair: {
                vectorEraseRects: [
                    // Spills outside badge containerBox {60,20,170,48} — must clamp inside.
                    {x: 52, y: 16, width: 126, height: 36, fill: BLUE_PILL},
                    // Non-matching fill — must stay untouched.
                    {x: 60, y: 70, width: 680, height: 80, fill: WHITE},
                    // Non-overlapping blue rect — must stay untouched.
                    {x: 400, y: 10, width: 20, height: 20, fill: BLUE_PILL},
                ],
                highlightEraseSpans: [
                    {x: 60, y: 244, width: 10, height: 2, background: WHITE, highlight: YELLOW_HL},
                ],
                texturedBoxes: [
                    {x0: 60, y0: 278, x1: 80, y1: 282},
                ],
            },
            translations: [
                '讨论',
                '12 月 24 日入手了 AirPods Pro 3，存储空间迅速下降，手机频繁重启。',
                '清理进程跟不上，每次连接都会重复复制固件文件导致系统数据持续膨胀。',
                '你可以自己查看该目录，它是公开的：',
                '截至今天仍然错误，同组机箱目录看起来没有问题。',
                '小节标题',
            ],
            measureCtx: ctx,
        });

        // Badge erase rect clamped inside containerBox {60,20,170,48}.
        expect(plan.vectorErases[0]).toEqual({x: 60, y: 20, width: 110, height: 28, fill: BLUE_PILL});
        expect(plan.vectorErases[1]).toEqual({x: 60, y: 70, width: 680, height: 80, fill: WHITE});
        expect(plan.vectorErases[2]).toEqual({x: 400, y: 10, width: 20, height: 20, fill: BLUE_PILL});

        const badge = plan.textBlocks.find(b => b.id === 0)!;
        expect(badge.align).toBe('center');
        expect(badge.verticalAlign).toBe('middle');
        expect(badge.bbox.x0).toBe(67); // 60 + round(28*0.25)=7
        expect(badge.bbox.x1).toBe(163); // 170 - 7
        expect(badge.bbox.y0).toBe(22); // 20 + 2
        expect(badge.bbox.y1).toBe(46); // 48 - 2

        const body1 = plan.textBlocks.find(b => b.id === 1)!;
        const body2 = plan.textBlocks.find(b => b.id === 2)!;
        const leadIn = plan.textBlocks.find(b => b.id === 3)!;
        const inlineCont = plan.textBlocks.find(b => b.id === 4)!;
        const heading = plan.textBlocks.find(b => b.id === 5)!;

        // Column left edge snapped from 63 to 60.
        expect(body1.bbox.x0).toBe(60);
        // Multi-line body blocks are top-anchored.
        expect(body1.verticalAlign).toBe('top');
        expect(body2.verticalAlign).toBe('top');
        // Single-line lead-in expanded vertically (height > 14) and harmonized cleanly to body fontSize.
        expect(leadIn.bbox.y1 - leadIn.bbox.y0).toBeGreaterThan(14);
        // Clamped cleanly against highlight y=246 (+2 -> 248) and texture y=278 (-2 -> 276) -> 28px room.
        expect(leadIn.bbox.y0).toBe(250);
        expect(leadIn.bbox.y1).toBe(276);
        expect(leadIn.verticalAlign).toBe('middle');
        // Inline continuation stays anchored at x0=108, expands right to columnRightX=740, and expands vertically.
        expect(inlineCont.bbox.x0).toBe(108);
        expect(inlineCont.bbox.x1).toBe(740);
        expect(inlineCont.bbox.y1 - inlineCont.bbox.y0).toBeGreaterThan(14);
        // Unified body font size and ink color across all body + inline continuation blocks.
        expect(Math.abs(leadIn.fontSize - body1.fontSize)).toBeLessThanOrEqual(0.75);
        expect(Math.abs(inlineCont.fontSize - body1.fontSize)).toBeLessThanOrEqual(0.75);
        expect(body1.color).toBe(body2.color);
        expect(leadIn.color).toBe(body1.color);
        expect(heading.verticalAlign).toBe('middle');
    });

    it('covers obstacle-blocked left snap, obstacle-clamped inline right expansion, vertical expansion vetoes, and non-article / no-ctx paths', async () => {
        const ctx = createMeasureCtx(0.55);
        const width = 600;
        const height = 260;

        const paragraphs: LayoutParagraph[] = [
            // Left obstacle blocking snap of para 1 from x0=64 to columnLeftX=60.
            makeParagraph(0, {x0: 56, y0: 40, x1: 62, y1: 60}, {text: '•', preserveSource: true}),
            makeParagraph(1, {x0: 64, y0: 40, x1: 500, y1: 68}, {
                text: 'Body blocked on left',
                baselinePitch: 28,
                semanticRole: 'body',
            }),
            // Inline continuation blocked on right by obstacle para 3.
            makeParagraph(2, {x0: 90, y0: 100, x1: 300, y1: 120}, {
                text: 'Continuation clamped',
                hasLeftInlineSibling: true,
                semanticRole: 'inline-continuation',
            }),
            makeParagraph(3, {x0: 360, y0: 100, x1: 420, y1: 120}, {text: 'Btn', preserveSource: true}),
            // Single-line body on highlight (non-solid) skips vertical expansion; neighbor tightly below clamps.
            makeParagraph(4, {x0: 60, y0: 150, x1: 480, y1: 164}, {
                text: 'Highlighted body',
                secondaryBg: YELLOW_HL,
                semanticRole: 'body',
            }),
            // Already-tall single-line body (height >= targetLineHeight) returns base.
            makeParagraph(5, {x0: 60, y0: 180, x1: 480, y1: 224}, {
                text: 'Tall single body',
                baselinePitch: 0,
                semanticRole: 'body',
            }),
            // Neighbor above para 1? Add a solid single-line body that clamps against para 1 above.
            makeParagraph(6, {x0: 60, y0: 72, x1: 480, y1: 86}, {
                text: 'Clamped by para 1 above',
                baselinePitch: 0,
                semanticRole: 'body',
            }),
        ];

        const ir = makeArticleIr(width, height, paragraphs, {bodyBaselinePitch: 0});
        const plan = await buildImageRenderPlan({
            layout: ir,
            repair: {},
            translations: ['•', '左侧受阻正文', '右侧受阻续写', 'Btn', '高亮正文', '高单行正文', '被上方段落限制'],
            measureCtx: ctx,
        });

        expect(plan.textBlocks.find(b => b.id === 1)!.bbox.x0).toBe(64);
        expect(plan.textBlocks.find(b => b.id === 2)!.bbox.x1).toBe(358); // 360 - 2
        expect(plan.textBlocks.find(b => b.id === 4)!.bbox.y0).toBe(150);
        expect(plan.textBlocks.find(b => b.id === 5)!.bbox.y1 - plan.textBlocks.find(b => b.id === 5)!.bbox.y0).toBe(44);
        expect(plan.textBlocks.find(b => b.id === 6)!.bbox.y0).toBe(70); // 68 + 2

        // No measureCtx + 2 body paragraphs covers item.lines === undefined branch in harmonizeRenderedBodyTypography call.
        const noCtxPlan = await buildImageRenderPlan({
            layout: makeArticleIr(width, height, [
                makeParagraph(0, {x0: 60, y0: 20, x1: 400, y1: 50}, {text: 'First body', semanticRole: 'body'}),
                makeParagraph(1, {x0: 60, y0: 70, x1: 400, y1: 100}, {text: 'Second body', semanticRole: 'body'}),
            ]),
            repair: {},
            translations: ['第一段正文', '第二段正文'],
        });
        expect(noCtxPlan.textBlocks).toHaveLength(2);
        expect(noCtxPlan.textBlocks[0].verticalAlign).toBe('middle');

        // Tightly pinned single-line body (blocked both top & bottom within 2px + vertically overlapping side box) returns base unchanged.
        const pinnedSingle = await buildImageRenderPlan({
            layout: makeArticleIr(width, height, [
                makeParagraph(0, {x0: 60, y0: 40, x1: 300, y1: 50}, {text: 'Top', preserveSource: true}),
                makeParagraph(1, {x0: 60, y0: 52, x1: 300, y1: 64}, {text: 'Pinned single', baselinePitch: 0, semanticRole: 'body'}),
                makeParagraph(2, {x0: 60, y0: 66, x1: 300, y1: 76}, {text: 'Bot', preserveSource: true}),
                makeParagraph(3, {x0: 280, y0: 54, x1: 340, y1: 62}, {text: 'Side', preserveSource: true}),
            ], {bodyBaselinePitch: 28}),
            repair: {},
            translations: ['Top', 'Pinned', 'Bot', 'Side'],
            measureCtx: ctx,
        });
        expect(pinnedSingle.textBlocks[0].bbox).toEqual({x0: 60, y0: 52, x1: 300, y1: 64});

        // Divergent inks across article body group leave each block's own ink color intact.
        const divergentPlan = await buildImageRenderPlan({
            layout: makeArticleIr(width, height, [
                makeParagraph(0, {x0: 60, y0: 20, x1: 500, y1: 80}, {
                    text: 'Dark para',
                    sourceBoxes: [{x0: 60, y0: 20, x1: 500, y1: 44}, {x0: 60, y0: 52, x1: 480, y1: 76}],
                    inkColor: [15, 15, 15],
                    semanticRole: 'body',
                }),
                makeParagraph(1, {x0: 60, y0: 100, x1: 500, y1: 160}, {
                    text: 'Blue para',
                    sourceBoxes: [{x0: 60, y0: 100, x1: 500, y1: 124}, {x0: 60, y0: 132, x1: 480, y1: 156}],
                    inkColor: [30, 80, 180],
                    semanticRole: 'body',
                }),
            ]),
            repair: {},
            translations: ['深色第一段', '蓝色第二段'],
            measureCtx: ctx,
        });
        expect(divergentPlan.textBlocks[0].color).not.toBe(divergentPlan.textBlocks[1].color);

        // Article with identical multi-line body paragraphs whose Pass-1 lineHeight is already inside 1.34-1.42x covers Pass-2 skip (!needsRelayout).
        const alreadyUniform = await buildImageRenderPlan({
            layout: makeArticleIr(width, height, [
                makeParagraph(0, {x0: 60, y0: 20, x1: 240, y1: 120}, {
                    text: 'First uniform line',
                    sourceBoxes: [{x0: 60, y0: 20, x1: 240, y1: 50}, {x0: 60, y0: 70, x1: 240, y1: 100}],
                    capHeight: 12,
                    baselinePitch: 0,
                    semanticRole: 'body',
                }),
                makeParagraph(1, {x0: 60, y0: 130, x1: 240, y1: 230}, {
                    text: 'Second uniform line',
                    sourceBoxes: [{x0: 60, y0: 130, x1: 240, y1: 160}, {x0: 60, y0: 180, x1: 240, y1: 210}],
                    capHeight: 12,
                    baselinePitch: 0,
                    semanticRole: 'body',
                }),
            ]),
            repair: {},
            translations: ['第一段统一行高包含更多文字确保两行排版', '第一段统一行高包含更多文字确保两行排版'],
            measureCtx: ctx,
        });
        expect(alreadyUniform.textBlocks[0].fontSize).toBeCloseTo(alreadyUniform.textBlocks[1].fontSize, 2);

        // Also cover non-article page with an inline-continuation and a body paragraph whose vertical box expands via neighbor clamp on a single-line below.
        const nonArticle = await buildImageRenderPlan({
            layout: {
                width,
                height,
                isOpaquePage: true,
                lines: [],
                columns: [],
                paragraphs: [
                    makeParagraph(0, {x0: 60, y0: 20, x1: 300, y1: 36}, {text: 'Short note', semanticRole: 'body'}),
                ],
            },
            repair: {},
            translations: ['简短正文'],
            measureCtx: ctx,
        });
        expect(nonArticle.textBlocks[0].verticalAlign).toBe('middle');

        // Header inline-continuation above firstBodyY must NOT stretch to columnRightX,
        // and single-line body paragraph with smaller capHeight grows up in Pass 2 to match multi-line body fontSize.
        const headerAndGrow = await buildImageRenderPlan({
            layout: makeArticleIr(800, 390, [
                makeParagraph(0, {x0: 260, y0: 20, x1: 420, y1: 42}, {
                    text: 'Header tag',
                    hasLeftInlineSibling: true,
                    semanticRole: 'inline-continuation',
                }),
                makeParagraph(1, {x0: 60, y0: 80, x1: 740, y1: 184}, {
                    text: 'First long body paragraph filling two crisp lines across the article column.',
                    sourceBoxes: [{x0: 60, y0: 80, x1: 740, y1: 118}, {x0: 60, y0: 132, x1: 740, y1: 170}],
                    baselinePitch: 52,
                    capHeight: 28,
                    semanticRole: 'body',
                }),
                makeParagraph(2, {x0: 60, y0: 200, x1: 740, y1: 304}, {
                    text: 'Second long body paragraph filling two crisp lines across the article column.',
                    sourceBoxes: [{x0: 60, y0: 200, x1: 740, y1: 238}, {x0: 60, y0: 252, x1: 740, y1: 290}],
                    baselinePitch: 52,
                    capHeight: 28,
                    semanticRole: 'body',
                }),
                makeParagraph(3, {x0: 60, y0: 326, x1: 740, y1: 346}, {
                    text: 'You can check it yourself:',
                    baselinePitch: 0,
                    capHeight: 19,
                    semanticRole: 'body',
                }),
            ], {bodyBaselinePitch: 52, columnRightX: 740}),
            repair: {},
            translations: [
                '标签文本',
                '第一段较长正文内容，用于在文章主阅读栏内排布两行清晰的中文文字。',
                '第二段较长正文内容，用于在文章主阅读栏内排布两行清晰的中文文字。',
                '你可以自己查看公开目录：',
            ],
            measureCtx: ctx,
        });
        expect(headerAndGrow.textBlocks.find(b => b.id === 0)!.bbox.x1).toBe(420);
        const multiSize = headerAndGrow.textBlocks.find(b => b.id === 1)!.fontSize;
        const singleLeadSize = headerAndGrow.textBlocks.find(b => b.id === 3)!.fontSize;
        expect(singleLeadSize).toBeGreaterThan(28);
        expect(Math.abs(singleLeadSize - multiSize)).toBeLessThanOrEqual(1);

        // Article with no 'body' paragraphs (only inline-continuation) covers firstBodyY = Infinity fallback.
        const noBodyArticle = await buildImageRenderPlan({
            layout: makeArticleIr(800, 120, [
                makeParagraph(0, {x0: 200, y0: 20, x1: 420, y1: 42}, {
                    text: 'Orphan continuation',
                    hasLeftInlineSibling: true,
                    semanticRole: 'inline-continuation',
                }),
            ], {bodyBaselinePitch: 0, columnRightX: 740}),
            repair: {},
            translations: ['孤立续写'],
            measureCtx: ctx,
        });
        expect(noBodyArticle.textBlocks[0].bbox.x1).toBe(420);
    });
});

describe('textBlockDraw verticalAlign support', () => {
    it('anchors multi-line text to top when verticalAlign is top and centers by default', () => {
        const fillCalls: Array<{text: string; x: number; y: number}> = [];
        const ctx = {
            save: vi.fn(),
            restore: vi.fn(),
            beginPath: vi.fn(),
            rect: vi.fn(),
            clip: vi.fn(),
            fillText: vi.fn((text: string, x: number, y: number) => {
                fillCalls.push({text, x, y});
            }),
            strokeText: vi.fn(),
            font: '',
            direction: 'ltr',
            textAlign: 'left',
            textBaseline: 'alphabetic',
            fillStyle: '',
            strokeStyle: '',
            lineWidth: 0,
            lineJoin: 'miter',
        } as unknown as CanvasRenderingContext2D;

        drawSingleRenderTextBlock(ctx, {
            id: 1,
            text: 'Line 1 Line 2',
            lines: ['Line 1', 'Line 2'],
            bbox: {x0: 20, y0: 100, x1: 300, y1: 200},
            align: 'left',
            verticalAlign: 'top',
            fontSize: 16,
            lineHeight: 24,
            fontWeight: 400,
            fontStyle: 'sans',
            color: '#111827',
        });
        expect(fillCalls[0].y).toBe(112); // 100 + 24 * 0.5
        expect(fillCalls[1].y).toBe(136); // 112 + 24

        fillCalls.length = 0;
        drawSingleRenderTextBlock(ctx, {
            id: 2,
            text: 'Line 1 Line 2',
            lines: ['Line 1', 'Line 2'],
            bbox: {x0: 20, y0: 100, x1: 300, y1: 200},
            align: 'left',
            verticalAlign: 'middle',
            fontSize: 16,
            lineHeight: 24,
            fontWeight: 400,
            fontStyle: 'sans',
            color: '#111827',
        });
        expect(fillCalls[0].y).toBe(138); // 100 + (100 - 48) * 0.5 + 12
        expect(fillCalls[1].y).toBe(162);
    });

    it('prevents bottom descender clipping on top-anchored multi-line article body blocks', async () => {
        const ctx = createMeasureCtx(0.55);
        // Case 1: maxLineHeight >= fontSize * 1.18 -> clamps lineHeight so lineHeight * lines <= boxHeight.
        const clampedPlan = await buildImageRenderPlan({
            layout: makeArticleIr(800, 300, [
                makeParagraph(0, {x0: 60, y0: 40, x1: 740, y1: 128}, {
                    text: 'First body paragraph with tight bottom edge for two lines of text.',
                    sourceBoxes: [{x0: 60, y0: 40, x1: 740, y1: 74}, {x0: 60, y0: 88, x1: 740, y1: 122}],
                    baselinePitch: 48,
                    capHeight: 28,
                    semanticRole: 'body',
                }),
                makeParagraph(1, {x0: 60, y0: 150, x1: 740, y1: 238}, {
                    text: 'Second body paragraph with tight bottom edge for two lines of text.',
                    sourceBoxes: [{x0: 60, y0: 150, x1: 740, y1: 184}, {x0: 60, y0: 198, x1: 740, y1: 232}],
                    baselinePitch: 48,
                    capHeight: 28,
                    semanticRole: 'body',
                }),
            ], {bodyBaselinePitch: 48}),
            repair: {},
            translations: [
                '12 月 24 日入手了 AirPods Pro 3，系统数据高达 45.58 GB，应用不断重置且手机反复注销重启。',
                '12 月 24 日入手了 AirPods Pro 3，系统数据高达 45.58 GB，应用不断重置且手机反复注销重启。',
            ],
            measureCtx: ctx,
        });
        for (const block of clampedPlan.textBlocks) {
            expect(block.verticalAlign).toBe('top');
            const boxH = block.bbox.y1 - block.bbox.y0;
            expect(block.lineHeight * block.lines!.length).toBeLessThanOrEqual(boxH + 0.001);
        }

        // Verify tight 2-line box also satisfies lineHeight * lines <= boxHeight without expanding into neighbors.
        const tightPlan = await buildImageRenderPlan({
            layout: makeArticleIr(800, 300, [
                makeParagraph(0, {x0: 60, y0: 40, x1: 210, y1: 86}, {
                    text: 'Tight multi line body paragraph that needs clamping.',
                    sourceBoxes: [{x0: 60, y0: 40, x1: 210, y1: 60}, {x0: 60, y0: 66, x1: 210, y1: 86}],
                    baselinePitch: 26,
                    capHeight: 16,
                    semanticRole: 'body',
                }),
                makeParagraph(1, {x0: 60, y0: 100, x1: 210, y1: 120}, {
                    text: 'Neighbor below',
                    preserveSource: true,
                }),
            ], {bodyBaselinePitch: 26}),
            repair: {},
            translations: ['两行正文内容测试换行效果啦。', 'Neighbor below'],
            measureCtx: ctx,
        });
        const tightBlock = tightPlan.textBlocks[0];
        expect(tightBlock.verticalAlign).toBe('top');
        expect(tightBlock.bbox.y1).toBe(86);
        expect(tightBlock.lineHeight * tightBlock.lines!.length).toBeLessThanOrEqual(tightBlock.bbox.y1 - tightBlock.bbox.y0 + 0.001);
    });
});
