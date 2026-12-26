/**
 * @file src/features/image-translation/adapters/legacyOcrCleanup.ts
 * 文件职责：在 Tesseract OCR 退役并统一迁移至 PaddleOCR 后，幂等回收旧版本遗留在 IndexedDB 与配置存储中的 Tesseract 语言包与状态记录。
 * 主要内容：导出 LEGACY_TESSERACT_MODEL_LANGUAGES、LEGACY_OCR_LANGUAGES_STORAGE_KEY 与 cleanupLegacyTesseractArtifacts；清理 keyval-store 中全部旧 fluent-read-image-ocr/*.traineddata 模型缓存（含竖排 jpn_vert）并移除 local:fluentReadImageOcrLanguages 状态键，同时优雅吞掉受限环境下的存储或 IndexedDB 不可用异常。
 * 模块边界：仅负责退役 Tesseract 产物的幂等回收，不触碰当前 PaddleOCR ONNX 模型缓存、不修改其他配置键，也不在导入时触发任何存储 I/O；调度时机由后台维护入口决定。
 */

import {configStorage} from '@/src/platform/storage/configStorageRuntime';
import {
    getImageOcrModelLanguages,
    IMAGE_OCR_LANGUAGE_PACKS,
    IMAGE_OCR_LANGUAGE_STATE_KEY,
} from '../ocrLanguages';
import {removeOcrModelFiles} from '../ocr/ocrModelCache';

export const LEGACY_OCR_LANGUAGES_STORAGE_KEY = `local:${IMAGE_OCR_LANGUAGE_STATE_KEY}` as const;

export const LEGACY_TESSERACT_MODEL_LANGUAGES: readonly string[] = Object.freeze(
    getImageOcrModelLanguages(IMAGE_OCR_LANGUAGE_PACKS.map(pack => pack.code)),
);

export interface LegacyOcrCleanupDependencies {
    readonly removeModelFiles?: (languages: readonly string[]) => Promise<void>;
    readonly storage?: {
        getItem<T>(key: string): Promise<T | null>;
        removeItem(key: string): Promise<void>;
    };
}

/** 幂等清理旧版 Tesseract 语言包缓存与状态键；存储或 IndexedDB 不可用时安全降级且不中断启动。 */
export async function cleanupLegacyTesseractArtifacts(
    dependencies: LegacyOcrCleanupDependencies = {},
): Promise<void> {
    const removeModelFiles = dependencies.removeModelFiles ?? removeOcrModelFiles;
    const storage = dependencies.storage ?? configStorage;

    try {
        await removeModelFiles(LEGACY_TESSERACT_MODEL_LANGUAGES);
    } catch {
        // IndexedDB 不可用、受限或无历史仓库时静默降级，不阻塞后台启动。
    }

    try {
        const existing = await storage.getItem<unknown>(LEGACY_OCR_LANGUAGES_STORAGE_KEY);
        if (existing !== null) {
            await storage.removeItem(LEGACY_OCR_LANGUAGES_STORAGE_KEY);
        }
    } catch {
        // 配置存储暂不可用时下次启动可再次幂等重试。
    }
}
