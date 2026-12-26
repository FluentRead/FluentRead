import { describe, expect, it } from 'vitest';
import { selectChangedTranslations } from '@/src/features/image-translation/core';
import { imageMaskBoxIntersects } from '@/src/features/image-translation/core/imageMaskBox';
import { runUnifiedBackgroundRepairSync } from '@/src/features/image-translation/inpainting/pipeline';
import {
    getImageOcrModelLanguages,
    getRequiredImageOcrLanguages,
    IMAGE_OCR_LANGUAGE_PACKS,
    IMAGE_OCR_RECOMMENDED_LANGUAGES,
    normalizeImageOcrLanguageCodes,
} from '@/src/features/image-translation/ocrLanguages';
import { getImageTextBackgroundColor, getImageTextColor } from '@/src/features/image-translation/rendering/rendering';
import {getAlignedImageLabelSlots} from '@/src/features/image-translation/labelContext';
import type {ImageTextRegion} from '@/src/features/image-translation/paragraphs';

it('短标签只能借原图中连续同栏的独立横排行', () => {
    const create = () => ['Look at the notary stamp.', 'CHECK THE SEAL', 'Compare the stamp.'].map((text, index) => ({
        line: {text, bbox: {x0: 44, x1: 320, y0: 32 + index * 66, y1: 61 + index * 66}} as ImageTextRegion,
        index,
    }));
    expect(getAlignedImageLabelSlots(create())).toEqual([1]);
    const controls = [
        (rows: ReturnType<typeof create>) => {rows[1].line.text = 'AN ACCOUNT NUMBER THAT IS TOO LONG TO FIT IN THE SHORT LABEL WINDOW';},
        (rows: ReturnType<typeof create>) => {rows[1].line.text = 'LABEL 103';},
        (rows: ReturnType<typeof create>) => {rows[0].index = -1;},
        (rows: ReturnType<typeof create>) => {rows[2].index = 3;},
        (rows: ReturnType<typeof create>) => {rows[0].line.vertical = true;},
        (rows: ReturnType<typeof create>) => {rows[1].line.quarterTurn = 1;},
        (rows: ReturnType<typeof create>) => {rows[2].line.sourceBoxes = [rows[1].line.bbox, rows[2].line.bbox];},
        (rows: ReturnType<typeof create>) => {rows[1].line.bbox.x0 += 300;},
        (rows: ReturnType<typeof create>) => {rows[1].line.bbox.y1 = Infinity;},
        (rows: ReturnType<typeof create>) => {rows[1].line.bbox.y1 = NaN;},
        (rows: ReturnType<typeof create>) => {rows[1].line.bbox.y1 = rows[1].line.bbox.y0;},
        (rows: ReturnType<typeof create>) => {rows[2].line.bbox.y0 += 100; rows[2].line.bbox.y1 += 100;},
        (rows: ReturnType<typeof create>) => {rows[2].line.bbox.y0 -= 48; rows[2].line.bbox.y1 -= 48;},
    ];
    for (const change of controls) {
        const rows = create();
        change(rows);
        expect(getAlignedImageLabelSlots(rows)).toEqual([]);
    }
});

it.each([
    [{x0:0,y0:0,x1:5,y1:5},{x0:6,y0:0,x1:8,y1:4},true],
    [{x0:0,y0:0,x1:5,y1:5},{x0:7,y0:0,x1:8,y1:4},false],
    [{x0:80,y0:80,x1:90,y1:120},{x0:76,y0:90,x1:77,y1:91},true],
    [{x0:80,y0:80,x1:90,y1:120},{x0:75,y0:90,x1:76,y1:91},false],
    [{x0:-10,y0:0,x1:-1,y1:5},{x0:0,y0:0,x1:2,y1:5},false],
] as const)('图片修补碰撞使用裁剪后的实际遮罩：%j、%j', (box,target,expected) => {
    expect(imageMaskBoxIntersects(box,100,100,target)).toBe(expected);
});

describe('图片翻译 OCR 工具', () => {
    it('按源语言选择最小 OCR 语言集', () => {
        for (const source of ['es', 'es-ES', 'es-MX', ' ES_ar ']) expect(getRequiredImageOcrLanguages(source)).toEqual(['spa', 'eng']);
        expect(getRequiredImageOcrLanguages('esperanto')).toEqual(['chi_sim', 'chi_tra', 'eng', 'jpn']);
        for (const source of ['en', 'en-US', ' EN_gb ']) expect(getRequiredImageOcrLanguages(source)).toEqual(['eng']);
        for (const [language, code] of [['ko', 'kor'], ['fr', 'fra'], ['ru', 'rus'], ['ja', 'jpn']]) {
            for (const source of [language, `${language}-XX`, ` ${language.toUpperCase()}_xx `]) expect(getRequiredImageOcrLanguages(source)).toEqual([code, 'eng']);
        }
        expect(getRequiredImageOcrLanguages('constructor')).toEqual(IMAGE_OCR_RECOMMENDED_LANGUAGES);
        expect(normalizeImageOcrLanguageCodes(['kor', 'fra', 'rus', 'kor'])).toEqual(['kor', 'fra', 'rus']);
        expect(getRequiredImageOcrLanguages('zh-Hans')).toEqual(['chi_sim', 'eng']);
        expect(getRequiredImageOcrLanguages('zh-Hant')).toEqual(['chi_tra', 'eng']);
        expect(getRequiredImageOcrLanguages('zh-TW')).toEqual(['chi_tra', 'eng']);
        expect(getRequiredImageOcrLanguages('zh-Hans-TW')).toEqual(['chi_sim', 'eng']);
        expect(getRequiredImageOcrLanguages('ja')).toEqual(['jpn', 'eng']);
        expect(IMAGE_OCR_RECOMMENDED_LANGUAGES).toEqual(['chi_sim', 'chi_tra', 'eng', 'jpn']);
        expect(IMAGE_OCR_LANGUAGE_PACKS.filter(pack => pack.recommended).map(pack => pack.code)).toEqual(IMAGE_OCR_RECOMMENDED_LANGUAGES);
        expect(getRequiredImageOcrLanguages('auto')).toEqual(['chi_sim', 'chi_tra', 'eng', 'jpn']);
    });

    it('日文语言包附带竖排模型，竖排模型紧跟横排模型且不改变主语言 (#654)', () => {
        expect(getImageOcrModelLanguages(['jpn', 'eng'])).toEqual(['jpn', 'jpn_vert', 'eng']);
        expect(getImageOcrModelLanguages(IMAGE_OCR_RECOMMENDED_LANGUAGES)).toEqual(['chi_sim', 'chi_tra', 'eng', 'jpn', 'jpn_vert']);
        expect(getImageOcrModelLanguages(['chi_sim', 'eng'])).toEqual(['chi_sim', 'eng']);
        expect(getImageOcrModelLanguages(['jpn', 'jpn'])).toEqual(['jpn', 'jpn_vert']);
        expect(getImageOcrModelLanguages([])).toEqual([]);
    });

    it('只接受支持的语言包并去重，保证下载状态可持久化', () => {
        expect(normalizeImageOcrLanguageCodes(['eng', 'jpn', 'eng', 'unsupported', null])).toEqual(['eng', 'jpn']);
        expect(normalizeImageOcrLanguageCodes(['chi_tra', 'eng', 'chi_tra'])).toEqual(['chi_tra', 'eng']);
        expect(normalizeImageOcrLanguageCodes(['spa', 'eng', 'spa'])).toEqual(['spa', 'eng']);
        expect(normalizeImageOcrLanguageCodes('eng')).toEqual([]);
    });

    it('不为微软原样返回的 OCR 行生成翻译覆盖层', () => {
        const lines = [
            { text: '中文标题', bbox: { x0: 0, y0: 0, x1: 40, y1: 12 } },
            { text: 'Hello world', bbox: { x0: 0, y0: 20, x1: 80, y1: 32 } },
            { text: 'Missing translation', bbox: { x0: 0, y0: 40, x1: 80, y1: 52 } },
        ];

        expect(selectChangedTranslations(lines, ['中文标题', '你好世界'])).toEqual([{
            text: '你好世界',
            bbox: { x0: 0, y0: 20, x1: 80, y1: 32 },
        }]);
    });

    it('对无效输入原样复制，并为无法扩散的整图遮罩保留原像素', () => {
        const source = new Uint8ClampedArray([12, 34, 56, 255]);
        const line = {text: 'x', bbox: {x0: 0, y0: 0, x1: 1, y1: 1}};

        expect(runUnifiedBackgroundRepairSync(source, 0, 1, [line]).pixels).toEqual(source);
        expect(runUnifiedBackgroundRepairSync(source, 1, 0, [line]).pixels).toEqual(source);
        expect(runUnifiedBackgroundRepairSync(new Uint8ClampedArray([1, 2, 3]), 1, 1, [line]).pixels).toEqual(new Uint8ClampedArray([1, 2, 3]));
        expect(runUnifiedBackgroundRepairSync(source, 1, 1, []).pixels).toEqual(source);
        expect(runUnifiedBackgroundRepairSync(source, 1, 1, [line]).pixels).toEqual(source);
    });

    it('从 OCR 框外围选择主背景色并自动选择可读文字颜色', () => {
        const pixels = new Uint8ClampedArray(3 * 3 * 4);
        for (let index = 0; index < pixels.length; index += 4) {
            pixels[index] = 245;
            pixels[index + 1] = 245;
            pixels[index + 2] = 245;
            pixels[index + 3] = 255;
        }
        // 放入一个少数深色像素，确保主色选择不会被单个噪点覆盖。
        pixels[0] = 16;
        pixels[1] = 16;
        pixels[2] = 16;

        expect(getImageTextBackgroundColor(pixels, 3, 3, {x0: 1, y0: 1, x1: 2, y1: 2}))
            .toBe('rgb(245,245,245)');
        expect(getImageTextBackgroundColor(new Uint8ClampedArray(), 0, 0, {x0: 0, y0: 0, x1: 0, y1: 0}))
            .toBe('rgb(255,255,255)');
        expect(getImageTextColor('rgb(240,240,240)')).toBe('#111827');
        expect(getImageTextColor('rgb(16,16,16)')).toBe('#ffffff');
        expect(getImageTextColor('invalid')).toBe('#111827');
    });

    it('用周边像素修复文字区域，而不是用整块纯色覆盖', () => {
        const width = 9;
        const height = 5;
        const source = new Uint8ClampedArray(width * height * 4);
        for (let y = 0; y < height; y += 1) {
            for (let x = 0; x < width; x += 1) {
                const offset = (y * width + x) * 4;
                source[offset] = x * 20;
                source[offset + 1] = y * 30;
                source[offset + 2] = 100;
                source[offset + 3] = 255;
            }
        }
        // 模拟文字像素：修复后不应继续保留这个明显的黑色残影。
        const textPixel = (2 * width + 4) * 4;
        source[textPixel] = 0;
        source[textPixel + 1] = 0;
        source[textPixel + 2] = 0;
        const result = runUnifiedBackgroundRepairSync(source, width, height, [{
            bbox: { x0: 3, y0: 1, x1: 6, y1: 4 },
        }]).pixels;

        const centre = textPixel;
        expect(result[centre]).toBeGreaterThan(source[centre]);
        expect(result[centre + 1]).toBeGreaterThan(source[centre + 1]);
        expect(result[centre + 2]).toBe(100);
        expect(result[centre + 3]).toBe(255);
    });
});
