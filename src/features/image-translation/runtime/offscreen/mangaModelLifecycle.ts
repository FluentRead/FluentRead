/**
 * @file src/features/image-translation/runtime/offscreen/mangaModelLifecycle.ts
 * 文件职责：在 Offscreen 运行时层集中协调漫画 OCR、修补与分割模型的会话释放和缓存删除生命周期。
 * 主要内容：导出全量清理 removeMangaModels、按资产细粒度清理 removeMangaModelAsset 以及无阻塞销毁 disposeMangaModels；复用 withMangaModelRemoval 互斥锁，确保先退出修补队列与 OCR 队列、释放推理 Worker 端口后再删除模型缓存。
 * 模块边界：位于 runtime/offscreen 编排层，单向协调 ocr/mangaOcr、inpainting/mangaInpainting 与同层 mangaInferenceClient/mangaOcrAssets，消除 ocr 子域对 inpainting 子域的反向依赖。
 */
import {mangaInpaintingRuntime} from '../../inpainting/mangaInpainting';
import {mangaOcrRuntime} from '../../ocr/mangaOcr';
import {mangaInferenceClient} from './mangaInferenceClient';
import {
    removeMangaModelAsset as removeMangaModelAssetFiles,
    withMangaModelRemoval,
    type MangaModelAssetKind,
} from './mangaOcrAssets';

let pendingRemoveAll: Promise<void> | undefined;

/** 设置清理和页面销毁共用模型会话生命周期。 */
export function removeMangaModels(): Promise<void> {
    if (pendingRemoveAll) return pendingRemoveAll;
    const task = withMangaModelRemoval(async () => {
        // 先等修补队列退出，再由 OCR 队列清除缓存；释放失败仍须尝试剩余清理。
        try {
            await mangaInpaintingRuntime.dispose();
        } finally {
            try {
                await mangaOcrRuntime.dispose();
            } finally {
                // 两个运行队列退出后，清除取消准备留下的无人端口，避免删除后重新写入模型缓存。
                mangaInferenceClient.dispose();
                await mangaOcrRuntime.removeModels();
            }
        }
    }).finally(() => {
        pendingRemoveAll = undefined;
    });
    pendingRemoveAll = task;
    return task;
}

/** 细粒度清理单类漫画模型资产时同样加互斥锁，先释放对应推理运行时与 Worker 端口再删缓存。 */
export function removeMangaModelAsset(kind: MangaModelAssetKind): Promise<void> {
    if (kind === 'all') return removeMangaModels();
    return withMangaModelRemoval(async () => {
        try {
            if (kind === 'ocr') {
                try {
                    await mangaOcrRuntime.dispose();
                } finally {
                    await mangaInferenceClient.release('ocr');
                }
            } else if (kind === 'inpainting') {
                try {
                    await mangaInpaintingRuntime.dispose();
                } finally {
                    await mangaInferenceClient.release('inpaint');
                }
            } else {
                await mangaInferenceClient.release('seg');
            }
        } finally {
            await removeMangaModelAssetFiles(kind);
        }
    });
}

/** 页面或离屏文档卸载时同步发起推理端口与双运行时异步释放。 */
export function disposeMangaModels(): void {
    mangaInferenceClient.dispose();
    void mangaOcrRuntime.dispose().catch(() => undefined);
    void mangaInpaintingRuntime.dispose().catch(() => undefined);
}
