import {describe, expect, it} from 'vitest';
import {measureTranslationText} from '@/src/core/stats/translationStatsMeasure';

describe('翻译统计请求规模测量', () => {
    it('单条原文按 Unicode 码点计字符并正确处理代理对', () => {
        const text = 'Hi, é 中文 😀 \uD83D end';
        const size = measureTranslationText(text);

        expect(size.segmentCount).toBe(1);
        expect(size.chars).toBe([...text].length);
    });

    it('批量原文累加段落与字符，非字符串槽位只计段落', () => {
        const segments = ['abc', 'дом', '😀', '\uDC00', '\uD83Dx'];
        const size = measureTranslationText([...segments, 42 as unknown as string]);

        expect(size.segmentCount).toBe(6);
        expect(size.chars).toBe(segments.reduce((sum, value) => sum + [...value].length, 0));
        expect(measureTranslationText([])).toEqual({segmentCount: 0, chars: 0});
    });
});
