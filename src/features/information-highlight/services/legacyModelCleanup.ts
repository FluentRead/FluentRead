/**
 * @file src/features/information-highlight/services/legacyModelCleanup.ts
 * 文件职责：在升级后一次性清理已退役智能高亮本地模型的 Cache API 遗留缓存，释放磁盘空间。
 * 主要内容：导出已退役缓存名清单与幂等清理函数 cleanupLegacyInformationHighlightModels，仅在浏览器提供 Cache API 时删除旧缓存并捕获受限环境异常。
 * 模块边界：不读取配置存储、不触发下载或网络请求，也不触碰共享 transformers-cache 或其他端侧引擎缓存。
 */
export const LEGACY_INFORMATION_HIGHLIGHT_MODEL_CACHES = [
    'fluent-read-information-highlight-model-v1',
    'fluent-read-information-highlight-model-qwen3-0.6b-v1',
] as const;

/** 幂等清理旧版智能高亮模型缓存；仅当 Cache API 可用且删除流程未抛错时返回 true。 */
export async function cleanupLegacyInformationHighlightModels(): Promise<boolean> {
    try {
        const cacheStorage = globalThis.caches;
        if (typeof cacheStorage?.delete !== 'function') return false;
        for (const name of LEGACY_INFORMATION_HIGHLIGHT_MODEL_CACHES) {
            await cacheStorage.delete(name);
        }
        return true;
    } catch {
        return false;
    }
}
