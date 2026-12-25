/**
 * @file src/features/selection-translation/content/selectionAudioHelpers.ts
 * 文件职责：为划词翻译内容卡片提供安全的音频 URL 校验、Blob Audio 创建异常回收与延后的 user-select 样式判定辅助函数。
 * 主要内容：导出 isAllowedExternalAudioUrl、createAudioFromBlobUrl 与 isUserSelectNone。
 * 模块边界：无状态纯辅助模块，不持有 Vue 响应式状态、播放器实例或后台消息通道，供 SelectionTranslator.vue 复用。
 */

/** 仅允许无凭据的 HTTPS 外部词典音频地址，防止 http/javascript/data 或带凭据 URL 被页面直接加载。 */
export function isAllowedExternalAudioUrl(rawUrl: string): boolean {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    } catch {
        return false;
    }
}

/** 基于 Blob URL 构造 Audio 实例；构造同步抛错时立即释放 Object URL，避免泄漏。 */
export function createAudioFromBlobUrl(blobUrl: string): HTMLAudioElement {
    try {
        return new Audio(blobUrl);
    } catch (error) {
        URL.revokeObjectURL(blobUrl);
        throw error;
    }
}

/** 检查目标元素（或其最近父元素）是否通过 CSS user-select: none 禁止划选。 */
export function isUserSelectNone(target: EventTarget | null): boolean {
    const element = target && typeof target === 'object'
        ? ('closest' in target && typeof (target as Element).closest === 'function'
            ? target as Element
            : 'parentElement' in target ? (target as Node).parentElement : null)
        : null;
    if (!element) return false;
    try {
        const style = window.getComputedStyle?.(element);
        return Boolean(
            style && (
                style.userSelect === 'none'
                || (style as CSSStyleDeclaration & {webkitUserSelect?: string}).webkitUserSelect === 'none'
            ),
        );
    } catch {
        return false;
    }
}
