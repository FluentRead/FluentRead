/**
 * @file src/features/video-subtitle/content/cacheInvalidation.ts
 * 文件职责：为内容脚本提供零依赖的视频字幕 L1 翻译缓存全局失效订阅表，避免通用消息处理器静态拉入字幕核心逻辑与配置目录。
 * 主要内容：维护当前文档内活跃视频字幕运行时的清空监听集合，导出幂等注销的 onVideoTranslationCacheCleared 与按快照顺序广播的 invalidateVideoTranslationCaches，供 translationCacheCleared 消息统一触发清理与重渲染。
 * 模块边界：本模块只保存内存中的回调集合，不注册浏览器消息监听、不读写存储或 DOM，也不吞掉回调异常；各视频字幕运行时必须在销毁时调用返回的注销函数以防止泄漏。
 */

const videoTranslationCacheClearListeners = new Set<() => void>();

/** 注册当前页面视频字幕 L1 缓存失效监听，返回幂等注销函数。 */
export function onVideoTranslationCacheCleared(listener: () => void): () => void {
    videoTranslationCacheClearListeners.add(listener);
    return () => {
        videoTranslationCacheClearListeners.delete(listener);
    };
}

/** 通知当前页面所有活跃的视频字幕运行时清空 L1 缓存并刷新状态。 */
export function invalidateVideoTranslationCaches(): void {
    for (const listener of [...videoTranslationCacheClearListeners]) {
        listener();
    }
}
