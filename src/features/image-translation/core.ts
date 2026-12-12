/**
 * @file src/features/image-translation/core.ts
 * 文件职责：提供图片翻译可复用的纯数据算法与核心 OCR 行类型契约，用于筛选真正发生变化的译文。
 * 主要内容：从 shared/image 复用 OcrLine 类型，定义带数字证据扩展的 NumericEvidenceOcrLine 类型，并提供 selectChangedTranslations（相同译文保留原文且不重复展示）。
 * 模块边界：该模块不接触 Canvas、网络或浏览器消息；OCR 执行归 ocrRuntime，像素修补与文本绘制归 services，页面展示归 content/runtime。
 */
import {hasDistinctTranslation} from '@/src/core/translation/result';
import type {OcrLine} from '@/src/shared/image/types';

export type {OcrLine} from '@/src/shared/image/types';

export type NumericEvidenceOcrLine = OcrLine & {
    numericConfidence?: number;
    guardOnly?: true;
    numericGuardText?: string;
    numericGuardConflict?: true;
};

function normalizeTranslationComparison(text: string): string {
    return text
        .toLocaleLowerCase()
        .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 只保留实际发生变化的 OCR 行。
 * 这样中文原文、品牌名或微软原样返回的内容不会被重新绘制成一张
 * 看似“已翻译”但实际没有变化的覆盖层。
 */
export function selectChangedTranslations<T extends OcrLine>(lines: T[], translations: string[]): T[] {
    return lines.flatMap((line, index) => {
        const text = translations[index]?.trim() || line.text;
        return !hasDistinctTranslation(line.text, text) || normalizeTranslationComparison(text) === normalizeTranslationComparison(line.text)
            ? []
            : [{...line, text}];
    });
}
