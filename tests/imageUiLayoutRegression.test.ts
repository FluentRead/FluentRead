import {describe, expect, it} from 'vitest';
import {groupImageParagraphs, type ImageTextRegion} from '@/src/features/image-translation/paragraphs';
import {
    bindImageParagraphGapEvidence,
    createImageParagraphGapConsumer,
    getImageParagraphGapEvidence,
    produceImageParagraphGapProofs,
} from '@/src/features/image-translation/layout/imageParagraphGapEvidence';
import {numericInformation, numericProtection} from '@/src/features/image-translation/core/mangaNumeric';
import type {MangaOcrPage} from '@/src/features/image-translation/ocr/mangaBubbles';

function region(
    text: string,
    x0: number,
    y0: number,
    width: number,
    height = 14,
    extra: Partial<ImageTextRegion> = {},
): ImageTextRegion {
    return {
        text,
        bbox: {x0, y0, x1: x0 + width, y1: y0 + height},
        fontSize: height,
        ...extra,
    };
}

function drawRect(
    pixels: Uint8ClampedArray,
    width: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: [number, number, number, number],
) {
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            pixels.set(color, (y * width + x) * 4);
        }
    }
}

function drawBorderedRect(
    pixels: Uint8ClampedArray,
    width: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    fill: [number, number, number, number],
    border: [number, number, number, number],
) {
    drawRect(pixels, width, x0, y0, x1, y1, fill);
    for (let x = x0; x < x1; x++) {
        pixels.set(border, (y0 * width + x) * 4);
        pixels.set(border, ((y1 - 1) * width + x) * 4);
    }
    for (let y = y0; y < y1; y++) {
        pixels.set(border, (y * width + x0) * 4);
        pixels.set(border, (y * width + (x1 - 1)) * 4);
    }
}

function drawInkStripes(
    pixels: Uint8ClampedArray,
    width: number,
    box: {x: number; y: number; width: number; height: number},
    color: [number, number, number, number] = [30, 35, 42, 255],
) {
    for (let y = box.y; y < box.y + box.height; y++) {
        for (let x = box.x + 2; x < box.x + box.width - 2; x += 4) {
            pixels.set(color, (y * width + x) * 4);
        }
    }
}

function runGapPipeline(page: MangaOcrPage, width: number, height: number, pixels: Uint8ClampedArray) {
    const proofs = produceImageParagraphGapProofs(page, width, height, pixels);
    const withProofs: MangaOcrPage = {...page, imageParagraphGapProofs: proofs};
    const consumer = createImageParagraphGapConsumer(withProofs, width, height);
    const regions: ImageTextRegion[] = withProofs.results.map(item => ({
        text: item.text,
        fontSize: item.box.height,
        bbox: {x0: item.box.x, y0: item.box.y, x1: item.box.x + item.box.width, y1: item.box.y + item.box.height},
    }));
    regions.forEach((line, index) => consumer.record(withProofs.results[index], line));
    consumer.seal(regions);
    bindImageParagraphGapEvidence(regions, 'ui-regression', width, height);
    const support = getImageParagraphGapEvidence(regions, 'ui-regression', width, height);
    return {proofs, regions, support, grouped: groupImageParagraphs(regions, support)};
}

describe('SI / 物理 / 计算计量单位数值保护', () => {
    it.each([
        '4.87 m', '14.75 g', '0.00 m', '0.00 g', '0.20 mm', '12 min', '1h 23m',
        '1h 23m 45s', '12m 30s', '4m32s', '12h45m', '12h50m', '1h23m45s', '100 mm/s', '2.4 kg', '256 MB', '60 Hz',
        '220 V', '65 W', '10 Ω', '10 Ω', '10g', '5m', '30s', '2h', '220V', '65W',
        '10 mm²', '10 mm³', '25 cm²', '12.5 cm³', '1.24 g/cm³',
        '12 cm', '3.5 km', '50 um', '50 µm', '400 nm', '500 mg', '250 ml', '250 mL',
        '16 ms', '50 ns', '20 us', '20 µs', '2 hr', '3 hrs', '45 sec',
        '48 kHz', '2.4 MHz', '3.6 GHz', '500 mW', '1.5 kW', '10 MW',
        '330 mV', '12 kV', '500 mA', '16 px', '12pt', '300 dpi', '400 ppi',
        '60 fps', '3600 rpm', '-3 dB', '64 kB', '128 KB', '16 GB', '2 TB',
        '512 KiB', '256 MiB', '4 GiB', '9.8 m/s', '120 km/h', '65 mph',
        '1.5 L', '2L', '3.3 V', '2.5 A', '5A', '293.15 K', '300K',
        '9.8 N', '50N', '4.2 J', '10J', '4.7 Ω', '8Ω', '1.5 s', '2.5 h', '65.5 W',
    ])('识别精确计量数值 %s 为受保护数字信息', text => {
        expect(numericInformation(text)).toBe(true);
        expect(numericProtection(text)).toBe(true);
    });

    it.each([
        '2 in stock', '3 to 5', '1 a day', 'Layer 2', 'Page 1 of 3', '5 items',
        '10 m', '5 g', '30 s', '2 h', '2 A', '1 L', '5 N', '10 J', '300 K',
        '4.87 M', '14.75 G', '10G', '30S', '220 v', '65 w', '256 mb', '60 hz', '12 MIN',
        '1²', '2³', '²³', '1h 60m', '12m 99s',
    ])('不把英文正文、错误大小写或无单位上标 %s 误判为计量数值', text => {
        expect(numericInformation(text)).toBe(false);
        expect(numericProtection(text)).toBe(false);
    });
});

describe('设置表单与锐角矩形弹窗的像素间隙分离', () => {
    function buildSettingsDialog(options: {
        withBubble?: boolean;
        darkHeaderBar?: boolean;
        tightGap?: boolean;
        leftWidgets?: boolean;
        numericPeers?: boolean;
        touchingPeers?: boolean;
        midGapBorder?: boolean;
        plainTwoColumn?: boolean;
        ellipticalBubble?: boolean;
    } = {}) {
        const width = 520, height = 240;
        const pixels = new Uint8ClampedArray(width * height * 4);
        drawRect(pixels, width, 0, 0, width, height, [220, 224, 230, 255]);
        const dialogBg: [number, number, number, number] = [255, 255, 255, 255];
        if (options.ellipticalBubble) {
            for (let y = 10; y < 220; y++) {
                for (let x = 10; x < 510; x++) {
                    if (((x - 260) / 245) ** 2 + ((y - 115) / 100) ** 2 <= 1) {
                        pixels.set(dialogBg, (y * width + x) * 4);
                    }
                }
            }
        } else {
            drawRect(pixels, width, 10, 10, 510, 220, dialogBg);
        }
        if (options.darkHeaderBar) {
            drawRect(pixels, width, 10, 10, 510, 15, [45, 50, 58, 255]);
        }

        const gap = options.tightGap ? 11 : 22;
        const y1 = options.ellipticalBubble ? 62 : 44, y2 = y1 + 14 + gap, y3 = y2 + 14 + gap;
        const labelX = options.leftWidgets ? 260 : options.ellipticalBubble ? 110 : 36;
        const peerX = options.leftWidgets ? 40 : 250;

        const labels = options.tightGap || options.touchingPeers
            ? [
                {text: 'Plate type', confidence: 0.99, box: {x: labelX, y: y1, width: 76, height: 14}},
                {text: 'Spiral vase', confidence: 0.99, box: {x: labelX, y: y2, width: 78, height: 14}},
            ]
            : [
                {text: 'Plate type', confidence: 0.99, box: {x: labelX, y: y1, width: 74, height: 14}},
                {text: 'Print sequence', confidence: 0.99, box: {x: labelX, y: y2, width: 96, height: 14}},
                {text: 'Spiral vase', confidence: 0.99, box: {x: labelX, y: y3, width: 78, height: 14}},
            ];

        const peerTexts = options.numericPeers
            ? ['4.87 m', '14.75 g', '0.00 m']
            : ['Same as Global Plate Type', 'Same as Global Print Sequence', 'Same as Global'];

        const peers = labels.map((label, index) => {
            const box = options.touchingPeers
                ? {x: peerX, y: index === 0 ? y1 : y1 + 14, width: options.leftWidgets ? 170 : 210, height: index === 0 ? 14 : 14 + gap}
                : {x: peerX, y: label.box.y, width: options.leftWidgets ? 170 : 210, height: 14};
            return {text: peerTexts[index], confidence: 0.99, box};
        });

        for (const item of labels) drawInkStripes(pixels, width, item.box);
        for (const [index, peer] of peers.entries()) {
            if (!options.plainTwoColumn && !options.numericPeers) {
                if (options.midGapBorder) {
                    drawRect(pixels, width, peer.box.x - 10, peer.box.y - 2, peer.box.x + peer.box.width + 10, peer.box.y + peer.box.height + 2, dialogBg);
                    if (index < peers.length - 1) {
                        const midY = peer.box.y + peer.box.height + Math.floor(gap / 2);
                        drawRect(pixels, width, peer.box.x - 10, midY, peer.box.x + peer.box.width + 10, midY + 1, [190, 194, 200, 255]);
                    }
                } else {
                    drawBorderedRect(
                        pixels,
                        width,
                        peer.box.x - 12,
                        peer.box.y - 4,
                        peer.box.x + peer.box.width + 12,
                        peer.box.y + peer.box.height + 4,
                        [246, 248, 250, 255],
                        [185, 190, 198, 255],
                    );
                }
            }
            drawInkStripes(pixels, width, peer.box);
        }

        // 附加远处插画使单框 matte 失败或侧窗失败以触发 flat-owner / tight-field 路径。
        if (options.withBubble && (options.numericPeers || options.plainTwoColumn || options.ellipticalBubble || options.midGapBorder)) {
            drawRect(pixels, width, 16, y1 + 2, 24, y1 + 10, [30, 35, 42, 255]);
        }

        const page: MangaOcrPage = {
            results: [...labels, ...peers],
            ...(options.withBubble ? {bubbles: [{bbox: {x0: 10, y0: 10, x1: 510, y1: 220}, results: []}]} : {}),
        };
        return {page, width, height, pixels, labels, peers};
    }

    it('设置表单左列标签在无气泡和锐角矩形气泡下均被右列带边框下拉框阻断，不纵向合并', () => {
        const plainDialog = buildSettingsDialog({withBubble: false});
        const plainOut = runGapPipeline(plainDialog.page, plainDialog.width, plainDialog.height, plainDialog.pixels);
        expect(plainOut.proofs).toEqual([]);
        expect(plainOut.grouped.map(r => r.text)).toEqual([
            'Plate type', 'Same as Global Plate Type',
            'Print sequence', 'Same as Global Print Sequence',
            'Spiral vase', 'Same as Global',
        ]);

        const rectBubble = buildSettingsDialog({withBubble: true});
        const rectOut = runGapPipeline(rectBubble.page, rectBubble.width, rectBubble.height, rectBubble.pixels);
        expect(rectOut.proofs).toEqual([]);
        expect(rectOut.grouped).toHaveLength(6);
    });

    it('顶栏非纯色但密度超 0.92 的矩形弹窗、居中紧邻行 tight-field、左侧控件、行间中线与受保护数字同行均否决合段', () => {
        for (const variant of [
            {withBubble: true, darkHeaderBar: true},
            {withBubble: false, tightGap: true},
            {withBubble: true, leftWidgets: true},
            {withBubble: true, numericPeers: true},
            {withBubble: true, midGapBorder: true},
            {withBubble: true, touchingPeers: true},
        ]) {
            const fixture = buildSettingsDialog(variant);
            const proofs = produceImageParagraphGapProofs(fixture.page, fixture.width, fixture.height, fixture.pixels);
            expect(proofs, JSON.stringify(variant)).toEqual([]);
        }
    });

    it('远距无关行不裁剪候选行的左右探测窗口；曲边漫画气泡和无边框双栏正文仍允许续行', () => {
        // 远距行位于 y=170，不影响 y=40..88 候选对的左右探测范围。
        const width = 320, height = 220;
        const pixels = new Uint8ClampedArray(width * height * 4);
        drawRect(pixels, width, 0, 0, width, height, [255, 255, 255, 255]);
        const page: MangaOcrPage = {
            results: [
                {text: 'FIRST LINE', confidence: 0.99, box: {x: 40, y: 40, width: 80, height: 14}},
                {text: 'SECOND LINE', confidence: 0.99, box: {x: 40, y: 74, width: 80, height: 14}},
                // 远距右侧同行不阻挡，但同带内的右控件边框位于 x=200，必须仍被看到。
                {text: 'FAR FOOTER', confidence: 0.99, box: {x: 150, y: 175, width: 80, height: 14}},
            ],
        };
        for (const item of page.results) drawInkStripes(pixels, width, item.box);
        drawBorderedRect(pixels, width, 195, 36, 260, 60, [240, 242, 245, 255], [160, 165, 175, 255]);
        expect(produceImageParagraphGapProofs(page, width, height, pixels)).toEqual([]);

        // 曲边椭圆形漫画气泡与无边框纯正文双栏仍可续行。
        const oval = buildSettingsDialog({withBubble: true, ellipticalBubble: true});
        expect(produceImageParagraphGapProofs(oval.page, oval.width, oval.height, oval.pixels).length).toBeGreaterThan(0);

        const plainTwoCol = buildSettingsDialog({withBubble: true, plainTwoColumn: true});
        expect(produceImageParagraphGapProofs(plainTwoCol.page, plainTwoCol.width, plainTwoCol.height, plainTwoCol.pixels).length).toBeGreaterThan(0);

        // 重叠但左右均未对齐的对端与紧贴 3px 的对端仍按真实像素判断，不误触发或越界。
        const overlapPeers = buildSettingsDialog({withBubble: true, plainTwoColumn: true});
        overlapPeers.peers[0].box.x = 250; overlapPeers.peers[0].box.width = 160;
        overlapPeers.peers[1].box.x = 270; overlapPeers.peers[1].box.width = 100;
        overlapPeers.peers[2].box.x = 390; overlapPeers.peers[2].box.width = 50;
        // 紧贴标签（间隔 3px）使水平 gutter 宽度 <= 0，覆盖无水平 gutter 分支。
        const tightPeer = buildSettingsDialog({withBubble: true, plainTwoColumn: true});
        tightPeer.labels.pop(); tightPeer.peers.pop();
        tightPeer.labels[1].box.width = tightPeer.labels[0].box.width;
        tightPeer.page.results = [...tightPeer.labels, ...tightPeer.peers];
        const tightX = tightPeer.labels[0].box.x + tightPeer.labels[0].box.width + 3;
        tightPeer.peers[0].box.x = tightX; tightPeer.peers[1].box.x = tightX;
        tightPeer.peers[0].box.width = 90; tightPeer.peers[1].box.width = 90;
        // 无气泡图片模式（bubbles: []）下：多行换行卡片正文（左侧有图标阻断侧窗、行距 1.0x <= 1.2x）仍可通过 flat-owner 续行合段，
        // 而同样 bubbles: [] 的设置表单（同行右列有带边框下拉框、行距 1.0x）仍被否决。
        for (const bg of [[255, 255, 255, 255], [32, 36, 42, 255]] as Array<[number, number, number, number]>) {
            const ink: [number, number, number, number] = bg[0] > 128 ? [25, 30, 38, 255] : [230, 236, 244, 255];
            const cardW = 420, cardH = 180;
            const cardPixels = new Uint8ClampedArray(cardW * cardH * 4);
            drawRect(cardPixels, cardW, 0, 0, cardW, cardH, bg);
            // 卡片左侧状态图标破坏单行侧窗清晰性，迫使进入 flat-owner 路径。
            drawRect(cardPixels, cardW, 20, 42, 34, 56, [40, 120, 220, 255]);
            const cardPage: MangaOcrPage = {
                bubbles: [],
                results: [
                    {text: 'Calculate the best filament grouping', confidence: 0.99, box: {x: 48, y: 40, width: 250, height: 14}},
                    {text: 'to minimize waste across spools', confidence: 0.99, box: {x: 48, y: 68, width: 220, height: 14}},
                    {text: 'during multi-color printing.', confidence: 0.99, box: {x: 48, y: 96, width: 180, height: 14}},
                ],
            };
            for (const item of cardPage.results) drawInkStripes(cardPixels, cardW, item.box, ink);
            const cardOut = runGapPipeline(cardPage, cardW, cardH, cardPixels);
            expect(cardOut.proofs).toHaveLength(2);
            expect(cardOut.proofs.some(p => p.mode === 'flat-owner')).toBe(true);
            expect(cardOut.grouped.map(r => r.text)).toEqual([
                'Calculate the best filament grouping to minimize waste across spools during multi-color printing.',
            ]);
        }

        // 无气泡图片模式（bubbles: []）下的设置表单（行距 1.0x <= 1.2x 且非居中，进入 flat-owner）仍被同行带边框下拉框否决。
        const noBubbleForm = buildSettingsDialog({withBubble: false});
        noBubbleForm.page.bubbles = [];
        // 将行距调整为 14px（1.0x <= 1.2x），且左右宽度差 > 0.3*14 避免触发 tight-field，直接命中 flat-owner 无气泡否决。
        noBubbleForm.labels[1].box.y = 72;
        noBubbleForm.labels[2].box.y = 100;
        noBubbleForm.peers[1].box.y = 72;
        noBubbleForm.peers[2].box.y = 100;
        drawRect(noBubbleForm.pixels, noBubbleForm.width, 10, 10, 510, 220, [255, 255, 255, 255]);
        for (const item of noBubbleForm.labels) drawInkStripes(noBubbleForm.pixels, noBubbleForm.width, item.box);
        for (const peer of noBubbleForm.peers) {
            drawBorderedRect(noBubbleForm.pixels, noBubbleForm.width, peer.box.x - 12, peer.box.y - 4, peer.box.x + peer.box.width + 12, peer.box.y + peer.box.height + 4, [246, 248, 250, 255], [185, 190, 198, 255]);
            drawInkStripes(noBubbleForm.pixels, noBubbleForm.width, peer.box);
        }
        expect(produceImageParagraphGapProofs(noBubbleForm.page, noBubbleForm.width, noBubbleForm.height, noBubbleForm.pixels)).toEqual([]);

        // 存在 layoutBubbles 但目标行在气泡之外时，不走无气泡短续行回退。
        const layoutBubblePage: MangaOcrPage = {
            bubbles: [],
            layoutBubbles: [{bbox: {x0: 300, y0: 10, x1: 410, y1: 120}, members: []}],
            results: [
                {text: 'OUTSIDE FIRST LINE', confidence: 0.99, box: {x: 48, y: 40, width: 170, height: 14}},
                {text: 'OUTSIDE SECOND LINE', confidence: 0.99, box: {x: 48, y: 68, width: 150, height: 14}},
            ],
        };
        const layoutPixels = new Uint8ClampedArray(420 * 140 * 4);
        drawRect(layoutPixels, 420, 0, 0, 420, 140, [255, 255, 255, 255]);
        drawRect(layoutPixels, 420, 20, 42, 34, 56, [40, 120, 220, 255]);
        for (const item of layoutBubblePage.results) drawInkStripes(layoutPixels, 420, item.box);
        expect(produceImageParagraphGapProofs(layoutBubblePage, 420, 140, layoutPixels)).toEqual([]);

        expect(produceImageParagraphGapProofs(overlapPeers.page, overlapPeers.width, overlapPeers.height, overlapPeers.pixels).length).toBeGreaterThan(0);
        expect(produceImageParagraphGapProofs(tightPeer.page, tightPeer.width, tightPeer.height, tightPeer.pixels).length).toBeGreaterThan(0);
    });
});

describe('紧凑数据表与表单行的段落否决及正文护栏', () => {
    it('深色五列数据表（含受保护数值 4.87 m / 14.75 g）与三列纯文本表保持单元格独立', () => {
        const darkTable: ImageTextRegion[] = [
            region('Filament', 20, 20, 60), region('Model', 120, 20, 50), region('Flushed', 210, 20, 55), region('Tower', 300, 20, 48), region('Total', 385, 20, 45),
            region('PLA', 20, 40, 32),
            region('4.87 m', 120, 40, 48, 14, {sourceBoxes: [{x0: 120, y0: 40, x1: 168, y1: 54}]}),
            region('0.00 m', 210, 40, 48, 14, {sourceBoxes: [{x0: 210, y0: 40, x1: 258, y1: 54}]}),
            region('0.00 m', 300, 40, 48, 14, {sourceBoxes: [{x0: 300, y0: 40, x1: 348, y1: 54}]}),
            region('4.87 m', 385, 40, 48, 14, {sourceBoxes: [{x0: 385, y0: 40, x1: 433, y1: 54}]}),
            region('PETG', 20, 60, 40),
            region('14.75 g', 120, 60, 52, 14, {sourceBoxes: [{x0: 120, y0: 60, x1: 172, y1: 74}]}),
            region('0.00 g', 210, 60, 46, 14, {sourceBoxes: [{x0: 210, y0: 60, x1: 256, y1: 74}]}),
            region('0.00 g', 300, 60, 46, 14, {sourceBoxes: [{x0: 300, y0: 60, x1: 346, y1: 74}]}),
            region('14.75 g', 385, 60, 52, 14, {sourceBoxes: [{x0: 385, y0: 60, x1: 437, y1: 74}]}),
        ];
        expect(groupImageParagraphs(darkTable)).toHaveLength(darkTable.length);

        const textTable: ImageTextRegion[] = [
            region('Name', 20, 20, 50), region('Type', 170, 20, 45), region('Status', 320, 20, 55),
            region('Alpha', 20, 40, 48), region('Local', 170, 40, 46), region('Active', 320, 40, 52),
            region('Beta', 20, 60, 42), region('Remote', 170, 60, 56), region('Paused', 320, 60, 54),
        ];
        expect(groupImageParagraphs(textTable)).toHaveLength(textTable.length);

        // 左列为受保护数值、右列为标签的紧凑两列表单也保持分离。
        const leftNumericForm: ImageTextRegion[] = [
            region('4.87 m', 20, 20, 48, 14, {sourceBoxes: [{x0: 20, y0: 20, x1: 68, y1: 34}]}),
            region('Length', 120, 20, 55),
            region('14.75 g', 20, 40, 52, 14, {sourceBoxes: [{x0: 20, y0: 40, x1: 72, y1: 54}]}),
            region('Weight', 120, 40, 55),
        ];
        expect(groupImageParagraphs(leftNumericForm)).toHaveLength(4);
    });

    it.each([false, true])('紧凑两列表单的短标签（含中英文）配非连续右栏控件时否决合段，大规模索引结果一致：%s', large => {
        const far = large ? Array.from({length: 64}, (_, i) => region(`Far ${i}`, 600, 400 + i * 30, 80)) : [];
        // 右栏因字号/列表起点无法连续成段。
        const formNonContinuing: ImageTextRegion[] = [
            region('Plate type', 20, 20, 65), region('Default', 220, 20, 60, 14),
            region('Print sequence', 20, 40, 82), region('2. By object', 220, 40, 90, 14),
            ...far,
        ];
        expect(groupImageParagraphs(formNonContinuing)).toHaveLength(4 + far.length);

        // 右栏被同行间小控件/符号遮挡，同时覆盖中文短标签首字宽度估算。
        const formObstructedPeer: ImageTextRegion[] = [
            region('热床类型', 20, 20, 56), region('全局默认', 220, 20, 60, 14),
            region('v', 235, 35, 8, 4),
            region('螺旋花瓶', 20, 40, 56), region('自动关闭', 220, 40, 60, 14),
            ...far,
        ];
        const obstructedResult = groupImageParagraphs(formObstructedPeer);
        expect(obstructedResult.some(r => r.text === '热床类型')).toBe(true);
        expect(obstructedResult.some(r => r.text === '螺旋花瓶')).toBe(true);

        // 右栏本身可连续成段时，即使左栏较短也不误拆双栏。
        const twoColProse: ImageTextRegion[] = [
            region('Short A', 20, 20, 50), region('Right column first line', 220, 20, 160),
            region('Short B', 20, 40, 50), region('Right column second line', 220, 40, 160),
            ...far,
        ];
        const proseResult = groupImageParagraphs(twoColProse);
        expect(proseResult.some(r => r.text === 'Short A Short B')).toBe(true);
        expect(proseResult.some(r => r.text === 'Right column first line Right column second line')).toBe(true);
    });

    it('护栏：双栏卡片换行说明、长首词换行、错列三项及注音归属均保持正常合并', () => {
        // 双栏卡片换行说明（宽行，不可被表单否决拆开）。
        const cards: ImageTextRegion[] = [
            region('Calculate the best filament', 20, 20, 175), region('Manually assign filament to', 240, 20, 175),
            region('grouping to minimize waste.', 20, 40, 170), region('the left or right nozzle.', 240, 40, 160),
        ];
        expect(groupImageParagraphs(cards).map(r => r.text)).toEqual([
            'Calculate the best filament grouping to minimize waste.',
            'Manually assign filament to the left or right nozzle.',
        ]);

        // 三栏并排特性卡片的多行换行说明（含第三栏右侧末列、末行短尾行与长首词换行）不能被三栏网格误拆。
        const threeCardLayout: ImageTextRegion[] = [
            region('Fast setup wizard for', 20, 20, 175), region('Smart filament tracking', 240, 20, 180), region('Cloud sync across all', 460, 20, 175),
            region('beginners and pros in', 20, 40, 170), region('for every spool slot in', 240, 40, 175), region('your desktop devices', 460, 40, 170),
            region('seconds.', 20, 60, 65), region('real time.', 240, 60, 72), region('seamlessly.', 460, 60, 80),
        ];
        expect(groupImageParagraphs(threeCardLayout).map(r => r.text)).toEqual([
            'Fast setup wizard for beginners and pros in seconds.',
            'Smart filament tracking for every spool slot in real time.',
            'Cloud sync across all your desktop devices seamlessly.',
        ]);

        // 首词无法放入第一行尾部剩余空间（不满足 1.5*small 边距），或第二行本身宽于 55% 栏宽时，按真实换行合并。
        const tightWrap: ImageTextRegion[] = [
            region('Intro', 20, 20, 48), region('1. Right', 150, 20, 60),
            region('Configuration', 20, 40, 68), region('2. Right', 150, 40, 60),
        ];
        expect(groupImageParagraphs(tightWrap).some(r => r.text === 'Intro Configuration')).toBe(true);

        const wideSecondLine: ImageTextRegion[] = [
            region('Note:', 20, 20, 42), region('1. Right', 240, 20, 60),
            region('with a full continuation line here.', 20, 40, 140), region('2. Right', 240, 40, 60),
        ];
        expect(groupImageParagraphs(wideSecondLine).some(r => r.text === 'Note: with a full continuation line here.')).toBe(true);

        // 三项存在但第三列完全不对齐，短单元不触发三栏网格否决。
        const unalignedThird: ImageTextRegion[] = [
            region('Left', 20, 20, 40), region('Mid', 180, 20, 40), region('Far A', 340, 20, 40),
            region('Next', 20, 40, 40), region('Col', 180, 40, 40), region('Far B', 500, 40, 40),
        ];
        expect(groupImageParagraphs(unalignedThird).some(r => r.text === 'Left Next')).toBe(true);

        // 存在竖排干扰和 guardOnly 干扰时，同行 peer 忽略它们且不阻塞正常合并。
        const withGuards: ImageTextRegion[] = [
            region('Left one', 20, 20, 50),
            {text: '', bbox: {x0: 150, y0: 20, x1: 180, y1: 34}, guardOnly: true},
            {text: '縦', bbox: {x0: 200, y0: 20, x1: 214, y1: 60}, vertical: true},
            region('Left two', 20, 40, 50),
            {text: '', bbox: {x0: 150, y0: 40, x1: 180, y1: 54}, guardOnly: true},
        ];
        expect(groupImageParagraphs(withGuards).some(r => r.text === 'Left one Left two')).toBe(true);

        // 横排与竖排附带日文注音时正常保留 ruby 元数据与物理归属。
        const rubyHorizontal: ImageTextRegion[] = [
            region('漢字', 40, 30, 60, 20),
            region('かんじ', 46, 16, 48, 10),
            region('続き', 40, 56, 60, 20),
        ];
        const groupedH = groupImageParagraphs(rubyHorizontal);
        expect(groupedH).toHaveLength(1);
        expect(groupedH[0].ruby).toHaveLength(1);

        const rubyVertical: ImageTextRegion[] = [
            {text: '漢字', bbox: {x0: 100, y0: 20, x1: 120, y1: 100}, vertical: true, fontSize: 20},
            {text: 'かんじ', bbox: {x0: 122, y0: 24, x1: 130, y1: 96}, vertical: true, fontSize: 8},
            {text: '続き', bbox: {x0: 74, y0: 20, x1: 94, y1: 100}, vertical: true, fontSize: 20},
        ];
        const groupedV = groupImageParagraphs(rubyVertical);
        expect(groupedV).toHaveLength(1);
        expect(groupedV[0].text).toBe('漢字続き');
    });

    it('键值冒号行与受保护数值右栏否决跨行合并，换行宽句仍正常合段', () => {
        // 连续键值冒号行（01/04/10：Cost / Filament change times / Total time）各自独立
        const kvLines: ImageTextRegion[] = [
            region('Total: 10.24 m / 30.85 g', 20, 20, 180, 14),
            region('Cost: 0.91', 20, 40, 80, 14),
            region('Total time: 1h43m', 20, 60, 130, 14),
        ];
        expect(groupImageParagraphs(kvLines)).toHaveLength(3);

        // 左栏标签右侧紧跟独立受保护数值（Total time: | 12h50m），下方 Options 不对齐右栏时仍否决合并
        const isolatedRightPeer: ImageTextRegion[] = [
            region('Total time:', 20, 20, 70, 14),
            region('12h50m', 180, 20, 56, 14, {sourceBoxes: [{x0: 180, y0: 20, x1: 236, y1: 34}]}),
            region('Options', 20, 40, 56, 14),
        ];
        expect(groupImageParagraphs(isolatedRightPeer).map(r => r.text)).toEqual(['Total time:', '12h50m', 'Options']);

        // 若左栏为宽换行句（宽度 >= span*0.55 或续词越过右栏起点），即使右侧存在独立受保护数字仍正常合段
        const wrappingBesideNumeric: ImageTextRegion[] = [
            region('Calculate the best filament', 20, 20, 140, 14),
            region('42', 200, 20, 20, 14, {sourceBoxes: [{x0: 200, y0: 20, x1: 220, y1: 34}]}),
            region('grouping for print.', 20, 40, 110, 14),
        ];
        expect(groupImageParagraphs(wrappingBesideNumeric).map(r => r.text)).toEqual([
            'Calculate the best filament grouping for print.',
            '42',
        ]);

        // 首行较短但续行首词很长、放不进首行剩余空间时同样按换行合并
        const longNextWordBesideNumeric: ImageTextRegion[] = [
            region('Auto', 20, 20, 40, 14),
            region('99', 140, 20, 20, 14, {sourceBoxes: [{x0: 140, y0: 20, x1: 160, y1: 34}]}),
            region('ConfigurationSettings', 20, 40, 100, 14),
        ];
        expect(groupImageParagraphs(longNextWordBesideNumeric).map(r => r.text)).toEqual([
            'Auto ConfigurationSettings',
            '99',
        ]);
    });
});

describe('近距像素屏障否决（分隔线、色阶、色块图例、标题样式跃迁与右控件）', () => {
    function runBarrierPipeline(page: MangaOcrPage, width: number, height: number, pixels: Uint8ClampedArray) {
        const proofs = produceImageParagraphGapProofs(page, width, height, pixels, undefined, true);
        const withProofs: MangaOcrPage = {...page, imageParagraphGapProofs: proofs};
        const consumer = createImageParagraphGapConsumer(withProofs, width, height);
        const regions: ImageTextRegion[] = withProofs.results.map(item => ({
            text: item.text,
            fontSize: item.box.height,
            bbox: {x0: item.box.x, y0: item.box.y, x1: item.box.x + item.box.width, y1: item.box.y + item.box.height},
        }));
        regions.forEach((line, index) => consumer.record(withProofs.results[index], line));
        consumer.seal(regions);
        bindImageParagraphGapEvidence(regions, 'barrier-regression', width, height);
        const support = getImageParagraphGapEvidence(regions, 'barrier-regression', width, height);
        return {proofs, regions, support, grouped: groupImageParagraphs(regions, support)};
    }

    it('1px 暗底分隔线、蓝色标注框与容器底色阶跃均生成 barrier-veto 并阻止跨容器合并', () => {
        // 1. 深色面板 1px 浅灰水平分隔线（Total time: / Options / Travel）
        const w = 320, h = 160;
        const darkPixels = new Uint8ClampedArray(w * h * 4);
        drawRect(darkPixels, w, 0, 0, w, h, [48, 48, 48, 255]);
        drawRect(darkPixels, w, 10, 56, 300, 57, [92, 92, 92, 255]); // 1px 分隔线
        const darkPage: MangaOcrPage = {
            results: [
                {text: 'Options', confidence: 0.99, box: {x: 40, y: 36, width: 72, height: 16}},
                {text: 'Travel', confidence: 0.99, box: {x: 40, y: 60, width: 64, height: 16}},
            ],
        };
        for (const item of darkPage.results) drawInkStripes(darkPixels, w, item.box, [235, 235, 235, 255]);
        const darkOut = runBarrierPipeline(darkPage, w, h, darkPixels);
        expect(darkOut.proofs.map(p => p.mode)).toEqual(['barrier-veto']);
        expect(darkOut.grouped.map(r => r.text)).toEqual(['Options', 'Travel']);

        // 2. 容器底色阶跃（Filament Grouping 白底 vs Left nozzle 浅灰底 #e2e2e2）
        const stepPixels = new Uint8ClampedArray(w * h * 4);
        drawRect(stepPixels, w, 0, 0, w, 58, [255, 255, 255, 255]);
        drawRect(stepPixels, w, 0, 58, w, h, [224, 224, 224, 255]);
        const stepPage: MangaOcrPage = {
            results: [
                {text: 'Filament Grouping', confidence: 0.99, box: {x: 30, y: 36, width: 130, height: 16}},
                {text: 'Left nozzle', confidence: 0.99, box: {x: 30, y: 60, width: 96, height: 16}},
            ],
        };
        for (const item of stepPage.results) drawInkStripes(stepPixels, w, item.box, [30, 30, 30, 255]);
        const stepOut = runBarrierPipeline(stepPage, w, h, stepPixels);
        expect(stepOut.proofs.map(p => p.mode)).toEqual(['barrier-veto']);
        expect(stepOut.grouped.map(r => r.text)).toEqual(['Filament Grouping', 'Left nozzle']);
        expect(stepOut.support?.forbids?.(stepOut.regions[0], stepOut.regions[1])).toBe(true);
        expect(stepOut.support?.forbids?.(stepOut.regions[1], stepOut.regions[0])).toBe(false);
    });

    it('行首彩色/实心方块图例阻止合段，左侧连续面板边框线不误判为图例标记', () => {
        const w = 320, h = 160;
        // 1. 彩色色块图例（■ Travel / ■ Retract）与无彩白色实心方块（■ Seams）
        for (const swatchColor of [[40, 120, 235, 255], [240, 240, 240, 255]] as Array<[number, number, number, number]>) {
            const pixels = new Uint8ClampedArray(w * h * 4);
            drawRect(pixels, w, 0, 0, w, h, [48, 48, 48, 255]);
            drawRect(pixels, w, 24, 38, 34, 48, [210, 50, 210, 255]); // 行 1 色块
            drawRect(pixels, w, 24, 62, 34, 72, swatchColor); // 行 2 色块（与行 1 在间隙中分离）
            const page: MangaOcrPage = {
                results: [
                    {text: 'Travel', confidence: 0.99, box: {x: 42, y: 36, width: 64, height: 16}},
                    {text: 'Seams', confidence: 0.99, box: {x: 42, y: 60, width: 64, height: 16}},
                ],
            };
            for (const item of page.results) drawInkStripes(pixels, w, item.box, [235, 235, 235, 255]);
            const out = runBarrierPipeline(page, w, h, pixels);
            expect(out.proofs.map(p => p.mode)).toEqual(['barrier-veto']);
            expect(out.grouped.map(r => r.text)).toEqual(['Travel', 'Seams']);
        }

        // 2. 左侧连续垂直边框贯通两行间隙 -> 不是独立行首图例，普通正文仍正常合并
        const barPixels = new Uint8ClampedArray(w * h * 4);
        drawRect(barPixels, w, 0, 0, w, h, [255, 255, 255, 255]);
        drawRect(barPixels, w, 24, 20, 30, 100, [40, 120, 235, 255]); // 连续竖条穿过行间中线
        const barPage: MangaOcrPage = {
            results: [
                {text: 'First wrapped line', confidence: 0.99, box: {x: 42, y: 36, width: 130, height: 16}},
                {text: 'second wrapped line', confidence: 0.99, box: {x: 42, y: 60, width: 130, height: 16}},
            ],
        };
        for (const item of barPage.results) drawInkStripes(barPixels, w, item.box, [30, 30, 30, 255]);
        const barOut = runBarrierPipeline(barPage, w, h, barPixels);
        expect(barOut.proofs).toEqual([]);
        expect(barOut.grouped.map(r => r.text)).toEqual(['First wrapped line second wrapped line']);
    });

    it('标题与正文的字色差、实测字高差、加粗笔画差与单侧右控件边框均触发 barrier-veto', () => {
        const w = 360, h = 160;
        const makePlain = () => {
            const p = new Uint8ClampedArray(w * h * 4);
            drawRect(p, w, 0, 0, w, h, [255, 255, 255, 255]);
            return p;
        };

        // 1. 深黑标题 vs 浅灰正文（Convenient Mode vs Calculate...）
        const colorP = makePlain();
        const colorPage: MangaOcrPage = {
            results: [
                {text: 'Convenient Mode', confidence: 0.99, box: {x: 30, y: 30, width: 120, height: 16}},
                {text: 'Calculate the filament grouping', confidence: 0.99, box: {x: 30, y: 52, width: 220, height: 15}},
            ],
        };
        drawInkStripes(colorP, w, colorPage.results[0].box, [25, 25, 25, 255]);
        drawInkStripes(colorP, w, colorPage.results[1].box, [110, 110, 110, 255]);
        expect(runBarrierPipeline(colorPage, w, h, colorP).grouped.map(r => r.text)).toEqual([
            'Convenient Mode',
            'Calculate the filament grouping',
        ]);

        // 2. 相同检测框高度但实测墨迹高度差 >= 1.28x（14px 标题 vs 9px 正文）
        const sizeP = makePlain();
        const sizePage: MangaOcrPage = {
            results: [
                {text: 'Section Title', confidence: 0.99, box: {x: 30, y: 30, width: 110, height: 16}},
                {text: 'Regular description line', confidence: 0.99, box: {x: 30, y: 52, width: 180, height: 16}},
            ],
        };
        drawInkStripes(sizeP, w, {x: 30, y: 31, width: 110, height: 14}, [30, 30, 30, 255]);
        drawInkStripes(sizeP, w, {x: 30, y: 55, width: 180, height: 9}, [30, 30, 30, 255]);
        expect(runBarrierPipeline(sizePage, w, h, sizeP).grouped).toHaveLength(2);

        // 3. 短加粗标题（每笔画宽 3px）vs 宽常规正文（每笔画宽 1px）
        const boldP = makePlain();
        const boldPage: MangaOcrPage = {
            results: [
                {text: 'Custom Mode', confidence: 0.99, box: {x: 30, y: 30, width: 110, height: 16}},
                {text: 'Manually assign filament to the nozzle.', confidence: 0.99, box: {x: 30, y: 52, width: 240, height: 16}},
            ],
        };
        for (let y = 32; y < 44; y++) {
            for (let x = 34; x < 134; x += 6) drawRect(boldP, w, x, y, x + 3, y + 1, [30, 30, 30, 255]);
        }
        drawInkStripes(boldP, w, {x: 30, y: 54, width: 240, height: 12}, [30, 30, 30, 255]);
        expect(runBarrierPipeline(boldPage, w, h, boldP).grouped).toHaveLength(2);

        // 4. 仅下一行右侧存在带边框下拉控件（Slicing Result 上方无右控件，下方 Color Scheme | [Filament]）
        const widgetP = makePlain();
        const widgetPage: MangaOcrPage = {
            results: [
                {text: 'Slicing Result', confidence: 0.99, box: {x: 30, y: 30, width: 100, height: 16}},
                {text: 'Color Scheme', confidence: 0.99, box: {x: 30, y: 52, width: 100, height: 16}},
                {text: 'Filament', confidence: 0.99, box: {x: 170, y: 52, width: 80, height: 16}},
            ],
        };
        for (const item of widgetPage.results) drawInkStripes(widgetP, w, item.box, [30, 30, 30, 255]);
        drawBorderedRect(widgetP, w, 150, 48, 280, 72, [242, 244, 248, 255], [160, 165, 175, 255]);
        const widgetOut = runBarrierPipeline(widgetPage, w, h, widgetP);
        expect(widgetOut.proofs.map(p => p.mode)).toEqual(['barrier-veto']);
        expect(widgetOut.grouped.map(r => r.text)).toEqual(['Slicing Result', 'Color Scheme', 'Filament']);

        // 若首行也有右同行项、或右同行项紧贴（无水平间隙）、或首行右侧存在像素干扰，则不误触发右控件否决
        const bothPeersP = makePlain();
        const bothPeersPage: MangaOcrPage = {
            results: [
                {text: 'Line A', confidence: 0.99, box: {x: 30, y: 30, width: 80, height: 16}},
                {text: 'Peer A', confidence: 0.99, box: {x: 170, y: 30, width: 80, height: 16}},
                {text: 'Line B', confidence: 0.99, box: {x: 30, y: 52, width: 80, height: 16}},
                {text: 'Peer B', confidence: 0.99, box: {x: 170, y: 52, width: 80, height: 16}},
            ],
        };
        for (const item of bothPeersPage.results) drawInkStripes(bothPeersP, w, item.box, [30, 30, 30, 255]);
        expect(produceImageParagraphGapProofs(bothPeersPage, w, h, bothPeersP, undefined, true)).toEqual([]);

        const tightPeerP = makePlain();
        const tightPeerPage: MangaOcrPage = {
            results: [
                {text: 'Line A', confidence: 0.99, box: {x: 30, y: 30, width: 80, height: 16}},
                {text: 'Line B', confidence: 0.99, box: {x: 30, y: 52, width: 80, height: 16}},
                {text: 'Peer B', confidence: 0.99, box: {x: 112, y: 52, width: 80, height: 16}},
            ],
        };
        for (const item of tightPeerPage.results) drawInkStripes(tightPeerP, w, item.box, [30, 30, 30, 255]);
        expect(produceImageParagraphGapProofs(tightPeerPage, w, h, tightPeerP, undefined, true).filter(p => p.mode === 'barrier-veto')).toEqual([]);

        const noisyTopP = makePlain();
        const noisyTopPage: MangaOcrPage = {
            results: [
                {text: 'Line A', confidence: 0.99, box: {x: 30, y: 30, width: 80, height: 16}},
                {text: 'Line B', confidence: 0.99, box: {x: 30, y: 52, width: 80, height: 16}},
                {text: 'Peer B', confidence: 0.99, box: {x: 170, y: 52, width: 80, height: 16}},
            ],
        };
        for (const item of noisyTopPage.results) drawInkStripes(noisyTopP, w, item.box, [30, 30, 30, 255]);
        drawRect(noisyTopP, w, 130, 36, 134, 42, [100, 100, 100, 255]); // 首行右侧也有非底色像素
        drawBorderedRect(noisyTopP, w, 150, 48, 280, 72, [242, 244, 248, 255], [160, 165, 175, 255]);
        expect(produceImageParagraphGapProofs(noisyTopPage, w, h, noisyTopP, undefined, true)).toEqual([]);
    });

    it('barrier-veto 严格校验边界、透明、预算上限、中间遮挡与伪造证明', () => {
        const w = 240, h = 160;
        const pixels = new Uint8ClampedArray(w * h * 4);
        drawRect(pixels, w, 0, 0, w, h, [255, 255, 255, 255]);
        drawRect(pixels, w, 10, 56, 220, 57, [120, 120, 120, 255]); // 1px 分隔线
        const a = {text: 'Row A', confidence: 0.99, box: {x: 30, y: 36, width: 80, height: 16}};
        const b = {text: 'Row B', confidence: 0.99, box: {x: 30, y: 60, width: 80, height: 16}};
        const c = {text: 'Row C', confidence: 0.99, box: {x: 30, y: 120, width: 80, height: 16}};
        drawInkStripes(pixels, w, a.box, [30, 30, 30, 255]);
        drawInkStripes(pixels, w, b.box, [30, 30, 30, 255]);
        const validProofs = produceImageParagraphGapProofs({results: [a, b, c]}, w, h, pixels, undefined, true);
        expect(validProofs).toHaveLength(1);

        // 1. 篡改 barrier-veto 证明（附带 flatOwner / 非法几何 / 非近距）均被消费者拒绝
        const proof = validProofs[0];
        for (const tampered of [
            {...proof, flatOwner: {x: 50, anchorY: 34, targetY: 58, runStart: 40, runEnd: 60}},
            {...proof, pixels: proof.pixels + 1},
            {...proof, previousGeometry: {...proof.previousGeometry, left: -1}},
        ]) {
            const page: MangaOcrPage = {results: [a, b], imageParagraphGapProofs: [tampered]};
            const consumer = createImageParagraphGapConsumer(page, w, h);
            const regions: ImageTextRegion[] = [a, b].map(item => ({
                text: item.text, fontSize: item.box.height,
                bbox: {x0: item.box.x, y0: item.box.y, x1: item.box.x + item.box.width, y1: item.box.y + item.box.height},
            }));
            regions.forEach((line, i) => consumer.record(page.results[i], line));
            consumer.seal(regions);
            bindImageParagraphGapEvidence(regions, 'bad', w, h);
            expect(getImageParagraphGapEvidence(regions, 'bad', w, h)).toBeUndefined();
        }

        // 2. 同起点多条 barrier-veto 复用 vetoes Set；修改数组元素后 forbids 立即失效
        const d = {text: 'Row D', confidence: 0.99, box: {x: 30, y: 60, width: 80, height: 16}};
        const multiPage: MangaOcrPage = {
            results: [a, b, d],
            imageParagraphGapProofs: [
                proof,
                {...proof, ordinal: 2, next: d, nextSnapshot: {text: d.text, confidence: d.confidence, box: {...d.box}}},
            ],
        };
        const multiConsumer = createImageParagraphGapConsumer(multiPage, w, h);
        const multiRegions: ImageTextRegion[] = multiPage.results.map(item => ({
            text: item.text, fontSize: item.box.height,
            bbox: {x0: item.box.x, y0: item.box.y, x1: item.box.x + item.box.width, y1: item.box.y + item.box.height},
        }));
        multiRegions.forEach((line, i) => multiConsumer.record(multiPage.results[i], line));
        multiConsumer.seal(multiRegions);
        bindImageParagraphGapEvidence(multiRegions, 'multi', w, h);
        const multiSupport = getImageParagraphGapEvidence(multiRegions, 'multi', w, h)!;
        expect(multiSupport.forbids?.(multiRegions[0], multiRegions[1])).toBe(true);
        expect(multiSupport.forbids?.(multiRegions[0], multiRegions[2])).toBe(true);
        multiRegions.push(region('Extra', 10, 10, 40));
        expect(multiSupport.forbids?.(multiRegions[0], multiRegions[1])).toBe(false);

        // 3. 中间存在物理文字遮挡、透明外环、贴近左边缘无左距、纯空墨迹、超预算均安全跳过
        const midBlocker = {text: 'X', confidence: 0.99, box: {x: 50, y: 54, width: 10, height: 4}};
        expect(produceImageParagraphGapProofs({results: [a, midBlocker, b]}, w, h, pixels, undefined, true)).toEqual([]);

        const transPixels = new Uint8ClampedArray(w * h * 4);
        expect(produceImageParagraphGapProofs({results: [a, b]}, w, h, transPixels, undefined, true)).toEqual([]);

        const leftEdgePixels = new Uint8ClampedArray(w * h * 4);
        drawRect(leftEdgePixels, w, 0, 0, w, h, [255, 255, 255, 255]);
        const edgeA = {text: 'A', confidence: 0.99, box: {x: 0, y: 36, width: 6, height: 6}};
        const edgeB = {text: 'B', confidence: 0.99, box: {x: 0, y: 44, width: 6, height: 6}};
        expect(produceImageParagraphGapProofs({results: [edgeA, edgeB]}, w, h, leftEdgePixels, undefined, true)).toEqual([]);

        // 无墨迹纯白框覆盖 sampleLineInkStyle 返回 undefined 分支
        const blankPixels = new Uint8ClampedArray(w * h * 4);
        drawRect(blankPixels, w, 0, 0, w, h, [255, 255, 255, 255]);
        expect(produceImageParagraphGapProofs({results: [a, b]}, w, h, blankPixels, undefined, true)).toEqual([]);

        // 密集行超 MAX_PAIRS / MAX_PIXELS 预算上限安全早停
        const many = Array.from({length: 135}, (_, i) => ({text: `L${i}`, confidence: 0.99, box: {x: 30, y: 10 + i, width: 80, height: 14}}));
        expect(produceImageParagraphGapProofs({results: many}, w, h, blankPixels, undefined, true).filter(p => p.mode === 'barrier-veto')).toEqual([]);

        // 端点区域累计超过 1Mi 预算时立即停止 closeScan
        const budgetW = 600, budgetH = 1500;
        const budgetPixels = new Uint8ClampedArray(budgetW * budgetH * 4);
        drawRect(budgetPixels, budgetW, 0, 0, budgetW, budgetH, [255, 255, 255, 255]);
        const budgetLines = Array.from({length: 14}, (_, i) => ({
            text: `Budget row ${i}`, confidence: 0.99, box: {x: 20, y: 20 + i * 95, width: 500, height: 80},
        }));
        expect(produceImageParagraphGapProofs({results: budgetLines}, budgetW, budgetH, budgetPixels, undefined, true)).toEqual([]);

        // 外环含少数异色噪点（覆盖多桶主色选择与离群点过滤）及间隙含非均匀三色纹理（覆盖非均匀横行不误判分隔线）
        const textureP = new Uint8ClampedArray(w * h * 4);
        drawRect(textureP, w, 0, 0, w, h, [255, 255, 255, 255]);
        drawInkStripes(textureP, w, a.box, [30, 30, 30, 255]);
        drawInkStripes(textureP, w, b.box, [30, 30, 30, 255]);
        // 在 a 的上外环 y=35 左右两端各放一小段异色像素，确保步进抽样命中最少 3 个桶（首桶计 1、主桶计多、尾桶计 1）
        drawRect(textureP, w, 29, 35, 33, 36, [20, 20, 20, 255]);
        drawRect(textureP, w, 105, 35, 111, 36, [200, 50, 50, 255]);
        // 在间隙 y=55 绘制三色分段（中位数 120 远离白底，但仅 33% 像素匹配中位数 < 75%）
        for (let x = 30; x < 110; x++) {
            const c = x < 56 ? 40 : x < 83 ? 120 : 200;
            textureP.set([c, c, c, 255], (55 * w + x) * 4);
        }
        expect(produceImageParagraphGapProofs({results: [a, b]}, w, h, textureP, undefined, true)).toEqual([]);

        // 观察期间修改原对象内容，结果被 sameItem 拒绝
        const mutableA = {text: 'MutA', confidence: 0.99, box: {x: 30, y: 36, width: 80, height: 16}};
        const mutableB = {text: 'MutB', confidence: 0.99, box: {x: 30, y: 60, width: 80, height: 16}};
        let checks = 0;
        expect(produceImageParagraphGapProofs({results: [mutableA, mutableB]}, w, h, pixels, () => {
            if (++checks === 4) mutableA.text = 'Changed';
        }, true)).toEqual([]);

        // 左边缘小噪点（mw < 5 / 不够密度）和无对齐对不误触发
        const speckP = new Uint8ClampedArray(w * h * 4);
        drawRect(speckP, w, 0, 0, w, h, [255, 255, 255, 255]);
        drawRect(speckP, w, 15, 62, 18, 65, [30, 30, 30, 255]); // 3x3 噪点
        drawInkStripes(speckP, w, a.box, [30, 30, 30, 255]);
        drawInkStripes(speckP, w, b.box, [30, 30, 30, 255]);
        const misaligned = {text: 'Far', confidence: 0.99, box: {x: 150, y: 60, width: 60, height: 16}};
        expect(produceImageParagraphGapProofs({results: [a, b, misaligned]}, w, h, speckP, undefined, true)).toEqual([]);

        // 稀疏空心点阵（mw>=5, mh>=5 但 count < 18）不误判为标记，且重叠间隙 gap=0 覆盖 gapBot<=gapTop 分支
        const sparseP = new Uint8ClampedArray(w * h * 4);
        drawRect(sparseP, w, 0, 0, w, h, [255, 255, 255, 255]);
        drawRect(sparseP, w, 14, 52, 15, 53, [30, 30, 30, 255]);
        drawRect(sparseP, w, 20, 58, 21, 59, [30, 30, 30, 255]);
        const touchA = {text: 'T1', confidence: 0.99, box: {x: 30, y: 36, width: 80, height: 16}};
        const touchB = {text: 'T2', confidence: 0.99, box: {x: 30, y: 52, width: 80, height: 16}};
        drawInkStripes(sparseP, w, touchA.box, [30, 30, 30, 255]);
        drawInkStripes(sparseP, w, touchB.box, [30, 30, 30, 255]);
        expect(produceImageParagraphGapProofs({results: [touchA, touchB]}, w, h, sparseP, undefined, true)).toEqual([]);

        // 重叠间隙 gap=0 且左侧有真实彩色方块，覆盖 gapBot <= gapTop 直接返回 true
        drawRect(sparseP, w, 14, 54, 22, 62, [40, 120, 235, 255]);
        expect(produceImageParagraphGapProofs({results: [touchA, touchB]}, w, h, sparseP, undefined, true).map(p => p.mode)).toEqual(['barrier-veto']);

        // oa 为 undefined（框高超过 64Ki 观察窗）时安全跳过
        const tallBox = {text: 'Huge', confidence: 0.99, box: {x: 0, y: 0, width: 400, height: 200}};
        const tallNext = {text: 'Huge2', confidence: 0.99, box: {x: 0, y: 205, width: 400, height: 200}};
        expect(produceImageParagraphGapProofs({results: [tallBox, tallNext]}, 500, 500, new Uint8ClampedArray(500 * 500 * 4).fill(255), undefined, true)).toEqual([]);

        // 超宽行（spanW > 96）覆盖 sampleLineInkStyle 抽样列分支
        const wideW = 300, wideH = 120;
        const wideP = new Uint8ClampedArray(wideW * wideH * 4);
        drawRect(wideP, wideW, 0, 0, wideW, wideH, [255, 255, 255, 255]);
        const wideA = {text: 'Wide title row', confidence: 0.99, box: {x: 20, y: 20, width: 200, height: 16}};
        const wideB = {text: 'Wide gray body row', confidence: 0.99, box: {x: 20, y: 40, width: 200, height: 16}};
        drawInkStripes(wideP, wideW, wideA.box, [20, 20, 20, 255]);
        drawInkStripes(wideP, wideW, wideB.box, [110, 110, 110, 255]);
        expect(produceImageParagraphGapProofs({results: [wideA, wideB]}, wideW, wideH, wideP, undefined, true).map(p => p.mode)).toEqual(['barrier-veto']);
    });

    it('大行距续行在普通图片模式下同样受蓝框边界、带单像素分节线的右控件及箭头缩进右栏数值保护否决，且 Total time: 不与 Options 合并', () => {
        // 1. 10_en-quality-mode.jpg：Filament Grouping + Left nozzle（gap=22 > 0.65*18），蓝框 + 白→灰底阶跃阻止 enumerate 产出续行证明
        const w = 420, h = 160;
        const blueBorderP = new Uint8ClampedArray(w * h * 4);
        drawRect(blueBorderP, w, 0, 0, w, 82, [255, 255, 255, 255]);
        drawRect(blueBorderP, w, 0, 82, w, 86, [0, 102, 255, 255]); // 蓝标注框顶边
        drawRect(blueBorderP, w, 0, 86, w, h, [226, 226, 226, 255]); // 灰底面板
        const fg = {text: 'Filament Grouping', confidence: 0.99, box: {x: 30, y: 42, width: 140, height: 18}};
        const ln = {text: 'Left nozzle', confidence: 0.99, box: {x: 30, y: 88, width: 100, height: 18}};
        drawInkStripes(blueBorderP, w, fg.box, [20, 20, 20, 255]);
        drawInkStripes(blueBorderP, w, ln.box, [30, 30, 30, 255]);
        expect(produceImageParagraphGapProofs({results: [fg, ln]}, w, h, blueBorderP, undefined, true)).toEqual([]);

        // 2. 09_en-support-filament.jpg：Raft / Filament for Supports（a 比 b 更宽且右侧有 1px 水平分节线）+ 带边框右控件行 -> 均不合并
        const raftP = new Uint8ClampedArray(w * h * 4);
        drawRect(raftP, w, 0, 0, w, h, [255, 255, 255, 255]);
        const raft = {text: 'Filament for Supports', confidence: 0.99, box: {x: 30, y: 20, width: 170, height: 22}};
        const raftLayers = {text: 'Support/raft base', confidence: 0.99, box: {x: 30, y: 58, width: 120, height: 22}};
        const layersUnit = {text: 'Default', confidence: 0.99, box: {x: 280, y: 58, width: 64, height: 22}};
        drawInkStripes(raftP, w, raft.box, [25, 25, 25, 255]);
        drawInkStripes(raftP, w, raftLayers.box, [25, 25, 25, 255]);
        drawInkStripes(raftP, w, layersUnit.box, [25, 25, 25, 255]);
        // Filament for Supports 中线处的 1px 浅灰水平分节线
        drawRect(raftP, w, 205, 31, 410, 32, [232, 232, 232, 255]);
        // Support/raft base 右侧的带边框下拉控件（位于 max(a.x1, b.x1)=200 右侧）
        drawBorderedRect(raftP, w, 240, 54, 360, 84, [255, 255, 255, 255], [190, 190, 190, 255]);
        expect(produceImageParagraphGapProofs({results: [raft, raftLayers, layersUnit]}, w, h, raftP, undefined, true)).toEqual([]);

        // 3. 09 Bottom Z distance (0.2) + Base pattern (chevron 缩进后的 Default)：同右栏重叠且含受保护数值 0.2 -> 不合并
        const formP = new Uint8ClampedArray(w * h * 4);
        drawRect(formP, w, 0, 0, w, h, [255, 255, 255, 255]);
        const bzd = {text: 'Bottom Z distance', confidence: 0.99, box: {x: 20, y: 20, width: 160, height: 22}};
        const numVal = {text: '0.2', confidence: 0.99, box: {x: 240, y: 18, width: 46, height: 26}};
        const bp = {text: 'Base pattern', confidence: 0.99, box: {x: 20, y: 60, width: 120, height: 22}};
        const defVal = {text: 'Default', confidence: 0.99, box: {x: 274, y: 58, width: 76, height: 26}};
        drawInkStripes(formP, w, bzd.box, [25, 25, 25, 255]);
        drawInkStripes(formP, w, bp.box, [25, 25, 25, 255]);
        expect(produceImageParagraphGapProofs({results: [bzd, numVal, bp, defVal]}, w, h, formP, undefined, false)).toEqual([]);
        const leftNum = {text: '0.2', confidence: 0.99, box: {x: 10, y: 58, width: 32, height: 26}};
        const leftRowA = {text: 'First line', confidence: 0.99, box: {x: 80, y: 20, width: 120, height: 22}};
        const leftRowB = {text: 'Second line', confidence: 0.99, box: {x: 80, y: 60, width: 120, height: 22}};
        expect(produceImageParagraphGapProofs({results: [leftNum, leftRowA, leftRowB]}, w, h, formP, undefined, false)).toEqual([]);

        // 4. 01/04 Total time: + 12h50m 与下方 Options + Display（右列未对齐）绝不合并；非冒号行配右侧 isolated 数值同样否决
        const timeRows: ImageTextRegion[] = [
            region('Total time:', 20, 20, 78, 17),
            region('12h50m', 168, 20, 61, 17),
            region('Options', 20, 46, 62, 20),
            region('Display', 276, 46, 58, 20),
        ];
        expect(groupImageParagraphs(timeRows).map(r => r.text)).toEqual(['Total time:', '12h50m', 'Options', 'Display']);

        const isolatedNumericPeer: ImageTextRegion[] = [
            region('Model', 20, 20, 50, 16),
            {...region('4.87 m', 180, 20, 52, 16), sourceBoxes: [{x0: 180, y0: 20, x1: 232, y1: 36}]},
            region('Tower', 20, 40, 50, 16),
        ];
        expect(groupImageParagraphs(isolatedNumericPeer).map(r => r.text)).toEqual(['Model', '4.87 m', 'Tower']);

        // 5. 02_image-9.png 双栏带边框表单对话（白底 + 右栏下拉边框 + 3 行缓存命中）：detectClosePairBarrier 早退不走拓扑洪泛
        const dialogW = 420, dialogH = 170;
        const dialogP = new Uint8ClampedArray(dialogW * dialogH * 4);
        drawRect(dialogP, dialogW, 0, 0, dialogW, dialogH, [255, 255, 255, 255]);
        const d1 = {text: 'Plate type', confidence: 0.99, box: {x: 20, y: 20, width: 96, height: 18}};
        const p1 = {text: 'Cool', confidence: 0.99, box: {x: 236, y: 20, width: 42, height: 18}};
        const d2 = {text: 'First layer', confidence: 0.99, box: {x: 20, y: 62, width: 96, height: 18}};
        const p2 = {text: 'Standard', confidence: 0.99, box: {x: 266, y: 62, width: 96, height: 18}};
        const d3 = {text: 'Other layer', confidence: 0.99, box: {x: 20, y: 104, width: 96, height: 18}};
        const p3 = {text: 'Default', confidence: 0.99, box: {x: 236, y: 104, width: 96, height: 18}};
        for (const item of [d1, p1, d2, p2, d3, p3]) drawInkStripes(dialogP, dialogW, item.box, [25, 25, 25, 255]);
        drawBorderedRect(dialogP, dialogW, 224, 14, 380, 44, [255, 255, 255, 255], [190, 190, 190, 255]);
        drawBorderedRect(dialogP, dialogW, 224, 56, 380, 86, [255, 255, 255, 255], [190, 190, 190, 255]);
        drawBorderedRect(dialogP, dialogW, 224, 98, 380, 128, [255, 255, 255, 255], [190, 190, 190, 255]);
        expect(produceImageParagraphGapProofs({results: [d1, p1, d2, p2, d3, p3]}, dialogW, dialogH, dialogP, undefined, true)).toEqual([]);

        // 6. 低内点率外环（彩色条纹底）走非平底分支，不误触发 peersHaveWidgetOrRowBoundary
        const noisyP = new Uint8ClampedArray(260 * 110 * 4);
        for (let y = 0; y < 110; y++) {
            for (let x = 0; x < 260; x++) {
                const c = (x % 3) * 85;
                noisyP.set([c, 255 - c, (x * 17) & 255, 255], (y * 260 + x) * 4);
            }
        }
        const n1 = {text: 'Title Line', confidence: 0.99, box: {x: 20, y: 16, width: 100, height: 18}};
        const n2 = {text: 'Second Line', confidence: 0.99, box: {x: 20, y: 58, width: 100, height: 18}};
        expect(produceImageParagraphGapProofs({results: [n1, n2]}, 260, 110, noisyP, undefined, true)).toEqual([]);

        // 7. 09_en-support-filament.jpg：即使下行的右栏数字（^v -1）被 OCR 漏检，只要上行已有同排受保护数值 peer（-1）也不得跨行合并
        const missPeerP = new Uint8ClampedArray(dialogW * dialogH * 4);
        drawRect(missPeerP, dialogW, 0, 0, dialogW, dialogH, [255, 255, 255, 255]);
        const expRow = {text: 'Initial layer expansion', confidence: 0.99, box: {x: 33, y: 20, width: 222, height: 23}};
        const expVal = {text: '-1', confidence: 0.99, box: {x: 363, y: 16, width: 47, height: 31}};
        const loopsRow = {text: 'Support wall loops', confidence: 0.99, box: {x: 33, y: 64, width: 196, height: 23}};
        for (const item of [expRow, expVal, loopsRow]) drawInkStripes(missPeerP, dialogW, item.box, [25, 25, 25, 255]);
        expect(produceImageParagraphGapProofs({results: [expRow, expVal, loopsRow]}, dialogW, dialogH, missPeerP, undefined, true)).toEqual([]);

        // 8. 15_image-2.png 并排双卡片紧行距正文（gap=2px，两卡间有竖直卡片边线）：closePotential 不得因卡片边线误发 barrier-veto
        const cardsW = 520, cardsH = 110;
        const cardsP = new Uint8ClampedArray(cardsW * cardsH * 4);
        drawRect(cardsP, cardsW, 0, 0, cardsW, cardsH, [255, 255, 255, 255]);
        drawBorderedRect(cardsP, cardsW, 12, 10, 240, 96, [242, 252, 246, 255], [0, 174, 66, 255]);
        drawBorderedRect(cardsP, cardsW, 260, 10, 500, 96, [255, 255, 255, 255], [210, 210, 210, 255]);
        const lc1 = {text: 'Generates filament grouping for', confidence: 0.99, box: {x: 24, y: 24, width: 200, height: 15}};
        const lc2 = {text: 'the left and right nozzles based', confidence: 0.99, box: {x: 24, y: 41, width: 200, height: 15}};
        const rc1 = {text: 'Generates filament grouping for', confidence: 0.99, box: {x: 272, y: 24, width: 200, height: 15}};
        const rc2 = {text: 'the left and right nozzles based', confidence: 0.99, box: {x: 272, y: 41, width: 200, height: 15}};
        for (const item of [lc1, lc2, rc1, rc2]) drawInkStripes(cardsP, cardsW, item.box, [30, 30, 30, 255]);
        expect(produceImageParagraphGapProofs({results: [lc1, lc2, rc1, rc2]}, cardsW, cardsH, cardsP, undefined, true)).toEqual([]);
    });

    it('双色选区高亮不误发 barrier-veto，真实分隔线与不同双色背景仍否决', () => {
        const w = 320, h = 110;
        const base = () => {
            const p = new Uint8ClampedArray(w * h * 4);
            drawRect(p, w, 0, 0, w, h, [255, 255, 255, 255]);
            return p;
        };
        const l1 = {text: 'First highlighted sentence', confidence: 0.99, box: {x: 20, y: 20, width: 240, height: 24}};
        const l2 = {text: 'second highlighted sentence', confidence: 0.99, box: {x: 20, y: 54, width: 240, height: 24}};

        // L1 左 65% 白 + 右 35% 浅蓝；L2 左 70% 浅蓝 + 右 30% 白 -> sharedTwoTone=true，不触发 barrier-veto
        const p = base();
        drawRect(p, w, 176, 18, 262, 46, [210, 228, 255, 255]);
        drawRect(p, w, 18, 52, 188, 80, [210, 228, 255, 255]);
        drawInkStripes(p, w, l1.box, [25, 25, 25, 255]);
        drawInkStripes(p, w, l2.box, [25, 25, 25, 255]);
        expect(produceImageParagraphGapProofs({results: [l1, l2]}, w, h, p, undefined, true)).toEqual([]);

        // 间隙内是浅蓝背景带（匹配 altBg）也不误判分隔线；真实灰分隔线仍触发 barrier-veto
        const blueBand = p.slice();
        drawRect(blueBand, w, 20, 48, 260, 50, [210, 228, 255, 255]);
        expect(produceImageParagraphGapProofs({results: [l1, l2]}, w, h, blueBand, undefined, true)).toEqual([]);

        const divider = p.slice();
        drawRect(divider, w, 20, 48, 260, 50, [150, 150, 150, 255]);
        expect(produceImageParagraphGapProofs({results: [l1, l2]}, w, h, divider, undefined, true).map(x => x.mode)).toEqual(['barrier-veto']);

        // 两侧 altBg 相同但主色不同（白+浅蓝 vs 浅灰+浅蓝 -> sharedTwoTone=true）；完全不相交的双色（白+红 vs 蓝+绿）仍触发否决
        const sameAlt = base();
        drawRect(sameAlt, w, 176, 18, 262, 46, [210, 228, 255, 255]);
        drawRect(sameAlt, w, 18, 52, 188, 80, [225, 225, 225, 255]);
        drawRect(sameAlt, w, 188, 52, 262, 80, [210, 228, 255, 255]);
        drawInkStripes(sameAlt, w, l1.box, [25, 25, 25, 255]);
        drawInkStripes(sameAlt, w, l2.box, [25, 25, 25, 255]);
        expect(produceImageParagraphGapProofs({results: [l1, l2]}, w, h, sameAlt, undefined, true)).toEqual([]);

        const disjoint = base();
        drawRect(disjoint, w, 212, 18, 262, 46, [255, 200, 200, 255]);
        drawRect(disjoint, w, 18, 52, 262, 80, [190, 230, 190, 255]);
        drawRect(disjoint, w, 212, 52, 262, 80, [190, 200, 250, 255]);
        drawInkStripes(disjoint, w, l1.box, [25, 25, 25, 255]);
        drawInkStripes(disjoint, w, l2.box, [25, 25, 25, 255]);
        expect(produceImageParagraphGapProofs({results: [l1, l2]}, w, h, disjoint, undefined, true).map(x => x.mode)).toEqual(['barrier-veto']);
    });

    it('horizontal-stitch 仅在同底色(含双色高亮)、无竖线且墨色一致时产出正证据并由 permitsHorizontal 许可拼合', () => {
        const w = 320, h = 100;
        const makeBg = () => {
            const p = new Uint8ClampedArray(w * h * 4);
            drawRect(p, w, 0, 0, w, h, [255, 255, 255, 255]);
            return p;
        };
        const left = {text: 'Left', confidence: 0.99, box: {x: 20, y: 30, width: 70, height: 20}};
        const right = {text: 'Right', confidence: 0.99, box: {x: 100, y: 30, width: 80, height: 20}};

        // 1. 词间干净白底同墨色 -> 产出 horizontal-stitch 并拼合 Left Right
        const cleanP = makeBg();
        drawInkStripes(cleanP, w, left.box, [25, 25, 25, 255]);
        drawInkStripes(cleanP, w, right.box, [25, 25, 25, 255]);
        const cleanOut = runBarrierPipeline({results: [left, right]}, w, h, cleanP);
        expect(cleanOut.proofs.map(p => p.mode)).toEqual(['horizontal-stitch']);
        expect(cleanOut.support?.permitsHorizontal?.(cleanOut.regions[0], cleanOut.regions[1])).toBe(true);
        expect(cleanOut.support?.permitsHorizontal?.(cleanOut.regions[1], cleanOut.regions[0])).toBe(false);
        expect(cleanOut.grouped.map(r => r.text)).toEqual(['Left Right']);

        // 2. Pair 2 宽标题片段 "AI" (h=49) + "Model Company, Jensen" (790x68, padded 67,704 > 65,536) 仍可拼合
        const pw = 960, ph = 140;
        const pair2P = new Uint8ClampedArray(pw * ph * 4).fill(255);
        const ai = {text: 'AI', confidence: 0.99, box: {x: 40, y: 36, width: 72, height: 49}};
        const model = {text: 'Model Company, Jensen', confidence: 0.99, box: {x: 130, y: 26, width: 790, height: 68}};
        drawInkStripes(pair2P, pw, ai.box, [22, 22, 22, 255]);
        drawInkStripes(pair2P, pw, model.box, [22, 22, 22, 255]);
        const pair2Out = runBarrierPipeline({results: [ai, model]}, pw, ph, pair2P);
        expect(pair2Out.proofs.map(p => p.mode)).toEqual(['horizontal-stitch']);
        expect(pair2Out.grouped.map(r => [r.text, r.fontSize])).toEqual([['AI Model Company, Jensen', 68]]);

        // 3. 竖向 1px 分隔线、非共享底色阶跃、强墨色反差（含同亮度红绿差>=48）均不发 horizontal-stitch
        const divP = cleanP.slice();
        drawRect(divP, w, 95, 24, 96, 56, [130, 130, 130, 255]);
        expect(produceImageParagraphGapProofs({results: [left, right]}, w, h, divP, undefined, true)).toEqual([]);

        const stepP = makeBg();
        drawRect(stepP, w, 98, 22, 190, 58, [215, 220, 228, 255]);
        drawInkStripes(stepP, w, left.box, [25, 25, 25, 255]);
        drawInkStripes(stepP, w, right.box, [25, 25, 25, 255]);
        expect(produceImageParagraphGapProofs({results: [left, right]}, w, h, stepP, undefined, true)).toEqual([]);

        const inkP = makeBg();
        drawInkStripes(inkP, w, left.box, [20, 20, 20, 255]);
        drawInkStripes(inkP, w, right.box, [120, 120, 120, 255]);
        expect(produceImageParagraphGapProofs({results: [left, right]}, w, h, inkP, undefined, true)).toEqual([]);

        const chromaP = makeBg();
        drawInkStripes(chromaP, w, left.box, [20, 120, 20, 255]);
        drawInkStripes(chromaP, w, right.box, [110, 80, 20, 255]);
        expect(produceImageParagraphGapProofs({results: [left, right]}, w, h, chromaP, undefined, true)).toEqual([]);

        // 4. 同排双色选区高亮（左 白+浅蓝，右 浅蓝+白）仍产出 horizontal-stitch，且覆盖 altBgA/altBgB 分支
        const hHiP = makeBg();
        drawRect(hHiP, w, 68, 26, 168, 54, [210, 228, 255, 255]);
        drawInkStripes(hHiP, w, left.box, [25, 25, 25, 255]);
        drawInkStripes(hHiP, w, right.box, [25, 25, 25, 255]);
        expect(produceImageParagraphGapProofs({results: [left, right]}, w, h, hHiP, undefined, true).map(p => p.mode)).toEqual(['horizontal-stitch']);

        // 4b. altBg 容差 <=18 兼容轻微压缩偏移的双色蓝高亮，且 clipped 底缘(pad=1 命墨)重试 pad=2 后仍可水平拼合
        const altTolP = cleanP.slice();
        drawRect(altTolP, w, 68, 26, 168, 54, [210, 228, 255, 255]);
        for (let x = 100; x < 168; x += 4) altTolP.set([200, 212, 240, 255], (29 * w + x) * 4);
        expect(produceImageParagraphGapProofs({results: [left, right]}, w, h, altTolP, undefined, true).map(p => p.mode)).toEqual(['horizontal-stitch']);

        const clipP = cleanP.slice();
        // 在 pad=1 底缘 (y=50) 涂黑模拟紧裁切笔划（pad=2 即 y=51 为干净白底）
        drawRect(clipP, w, 20, 50, 90, 51, [20, 20, 20, 255]);
        drawRect(clipP, w, 100, 50, 180, 51, [20, 20, 20, 255]);
        expect(produceImageParagraphGapProofs({results: [left, right]}, w, h, clipP, undefined, true).map(p => p.mode)).toEqual(['horizontal-stitch']);

        // 5. 间隙内有遮挡、无墨迹、透明外环、观察窗超限、无 gapX 的非均匀竖列、回调篡改、预算耗尽与 MAX_PAIRS 早停
        const mid = {text: 'I', confidence: 0.99, box: {x: 93, y: 32, width: 4, height: 16}};
        expect(produceImageParagraphGapProofs({results: [left, mid, right]}, w, h, cleanP, undefined, true)).toEqual([]);

        const touchRight = {text: 'Right', confidence: 0.99, box: {x: 90, y: 30, width: 80, height: 20}};
        const touchP = makeBg();
        drawInkStripes(touchP, w, left.box, [25, 25, 25, 255]);
        drawInkStripes(touchP, w, touchRight.box, [25, 25, 25, 255]);
        expect(produceImageParagraphGapProofs({results: [left, touchRight]}, w, h, touchP, undefined, true).map(p => p.mode)).toEqual(['horizontal-stitch']);

        const shortL = {text: 'A', confidence: 0.99, box: {x: 20, y: 30, width: 20, height: 4}};
        const shortR = {text: 'B', confidence: 0.99, box: {x: 42, y: 30, width: 20, height: 4}};
        const shortP = makeBg();
        drawInkStripes(shortP, w, shortL.box, [25, 25, 25, 255]);
        drawInkStripes(shortP, w, shortR.box, [25, 25, 25, 255]);
        expect(produceImageParagraphGapProofs({results: [shortL, shortR]}, w, h, shortP, undefined, true).map(p => p.mode)).toEqual(['horizontal-stitch']);

        // 无墨迹（left/right）与透明外环均不产出 horizontal-stitch
        const blankP = makeBg();
        expect(produceImageParagraphGapProofs({results: [left, right]}, w, h, blankP, undefined, true)).toEqual([]);
        const onlyLeftInk = makeBg();
        drawInkStripes(onlyLeftInk, w, left.box, [25, 25, 25, 255]);
        expect(produceImageParagraphGapProofs({results: [left, right]}, w, h, onlyLeftInk, undefined, true)).toEqual([]);
        expect(produceImageParagraphGapProofs({results: [left, right]}, w, h, new Uint8ClampedArray(w * h * 4), undefined, true)).toEqual([]);

        // 超高 box (oa undefined) 跳过
        const hugeL = {text: 'HugeL', confidence: 0.99, box: {x: 0, y: 0, width: 400, height: 200}};
        const hugeR = {text: 'HugeR', confidence: 0.99, box: {x: 408, y: 0, width: 400, height: 200}};
        expect(produceImageParagraphGapProofs({results: [hugeL, hugeR]}, 900, 300, new Uint8ClampedArray(900 * 300 * 4).fill(255), undefined, true)).toEqual([]);

        // 非均匀竖列不误判为分隔线 -> 产出 horizontal-stitch
        const noisyColP = cleanP.slice();
        for (let y = 30; y < 50; y++) noisyColP.set(y < 36 ? [40, 40, 40, 255] : y < 43 ? [130, 130, 130, 255] : [210, 210, 210, 255], (y * w + 95) * 4);
        expect(produceImageParagraphGapProofs({results: [left, right]}, w, h, noisyColP, undefined, true).map(p => p.mode)).toEqual(['horizontal-stitch']);

        // 回调中篡改 raw 对象 -> sameItem 拒绝
        const mutL = {text: 'MutL', confidence: 0.99, box: {...left.box}};
        const mutR = {text: 'MutR', confidence: 0.99, box: {...right.box}};
        let mutChecks = 0;
        expect(produceImageParagraphGapProofs({results: [mutL, mutR]}, w, h, cleanP, () => {
            if (++mutChecks === 6) mutL.text = 'Changed';
        }, true)).toEqual([]);

        // 预算耗尽早停 (reserve(stitchCost) 失败)
        const multiW = 1400, multiH = 300;
        const multiP = new Uint8ClampedArray(multiW * multiH * 4).fill(255);
        const hBudget: MangaOcrPage['results'] = [];
        for (let row = 0; row < 20; row++) {
            const x = 10 + (row % 2) * 510;
            hBudget.push({text: `B${row}A`, confidence: 0.99, box: {x, y: 10 + row * 12, width: 480, height: 80}});
            hBudget.push({text: `B${row}B`, confidence: 0.99, box: {x: x + 490, y: 10 + row * 12, width: 480, height: 80}});
        }
        expect(produceImageParagraphGapProofs({results: hBudget}, multiW, multiH, multiP, undefined, true).filter(p => p.mode === 'horizontal-stitch')).toEqual([]);

        // 消费者：拒绝非 horizontalPotential 与伪造字段；同起点多条复用 Set；数组变更后失效
        const validH = cleanOut.proofs[0];
        const farR = {text: 'FarR', confidence: 0.99, box: {x: 200, y: 30, width: 80, height: 20}};
        for (const bad of [
            {...validH, flatOwner: {x: 50, anchorY: 28, targetY: 28, runStart: 40, runEnd: 60}},
            {...validH, pixels: validH.pixels + 1},
            {...validH, next: farR, nextSnapshot: {text: farR.text, confidence: farR.confidence, box: {...farR.box}}},
        ]) {
            const c = createImageParagraphGapConsumer({results: [left, right, farR], imageParagraphGapProofs: [bad]}, w, h);
            const regs: ImageTextRegion[] = [left, right, farR].map(it => ({text: it.text, fontSize: it.box.height, bbox: {x0: it.box.x, y0: it.box.y, x1: it.box.x + it.box.width, y1: it.box.y + it.box.height}}));
            regs.forEach((r, i) => c.record([left, right, farR][i], r));
            c.seal(regs);
            bindImageParagraphGapEvidence(regs, 'badh', w, h);
            expect(getImageParagraphGapEvidence(regs, 'badh', w, h)).toBeUndefined();
        }
        const right2 = {text: 'Right2', confidence: 0.99, box: {x: 100, y: 30, width: 80, height: 20}};
        const multiHPage: MangaOcrPage = {
            results: [left, right, right2],
            imageParagraphGapProofs: [
                validH,
                {...validH, ordinal: 2, next: right2, nextSnapshot: {text: right2.text, confidence: right2.confidence, box: {...right2.box}}},
            ],
        };
        const hc = createImageParagraphGapConsumer(multiHPage, w, h);
        const hRegs: ImageTextRegion[] = multiHPage.results.map(it => ({text: it.text, fontSize: it.box.height, bbox: {x0: it.box.x, y0: it.box.y, x1: it.box.x + it.box.width, y1: it.box.y + it.box.height}}));
        hRegs.forEach((r, i) => hc.record(multiHPage.results[i], r));
        hc.seal(hRegs);
        bindImageParagraphGapEvidence(hRegs, 'multih', w, h);
        const hs = getImageParagraphGapEvidence(hRegs, 'multih', w, h)!;
        expect(hs.permitsHorizontal?.(hRegs[0], hRegs[1])).toBe(true);
        expect(hs.permitsHorizontal?.(hRegs[0], hRegs[2])).toBe(true);
        hRegs.push(region('Extra', 10, 10, 20));
        expect(hs.permitsHorizontal?.(hRegs[0], hRegs[1])).toBe(false);

        // horizontalScan 达到 MAX_PAIRS 早停
        const hMany = Array.from({length: 135}, (_, i) => ({text: `H${i}`, confidence: 0.99, box: {x: 10 + i * 2, y: 30, width: 20, height: 14}}));
        expect(produceImageParagraphGapProofs({results: hMany}, w * 2, h, new Uint8ClampedArray(w * 2 * h * 4).fill(255), undefined, true).filter(p => p.mode === 'horizontal-stitch')).toEqual([]);
    });
});
