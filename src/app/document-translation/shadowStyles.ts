/**
 * @file src/app/document-translation/shadowStyles.ts
 * 文件职责：为文档与 PDF 阅读页中创建的封闭 Shadow Root 提供基础隔离样式与同源页面样式表实时镜像能力。
 * 主要内容：导出文档浮层通用的宿主隔离样式常量，以及按需克隆并增量同步 document.head 中 stylesheet 与 style 节点的 mirrorPageStyles 辅助函数；卸载时断开 MutationObserver 并移除所有镜像样式节点。
 * 模块边界：纯 DOM 样式镜像辅助模块，不导入 webextension-polyfill、Vue 或任何业务配置与存储服务，确保文档组件与纯 Node DOM 测试均可安全复用。
 */

export const DOCUMENT_SHADOW_FOUNDATION_CSS = ':host{all:initial!important;display:block!important;width:0!important;height:0!important;overflow:visible!important;color-scheme:light dark}*,*::before,*::after{box-sizing:border-box}';

/** 扩展页面中已有的同源构建样式同时放进 Shadow Root，包含卡片和阅读子组件的 scoped CSS。 */
export function mirrorPageStyles(document: Document, shadow: ShadowRoot): () => void {
    const copies = new Map<Element, Element>();
    const sync = () => {
        const originals = new Set(Array.from(document.head.querySelectorAll('link[rel="stylesheet"],style')));
        for (const [original, copy] of copies) {
            if (!originals.has(original)) {copy.remove(); copies.delete(original);}
        }
        for (const original of originals) {
            const previous = copies.get(original);
            if (previous?.isEqualNode(original)) continue;
            previous?.remove();
            const copy = original.cloneNode(true) as Element;
            copies.set(original, copy);
            shadow.append(copy);
        }
    };
    sync();
    // 只重建实际发生变化的样式；追加按需组件 CSS 时保留其他已加载链接。
    const observer = new MutationObserver(sync);
    observer.observe(document.head, {childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['href', 'rel', 'media', 'disabled']});
    return () => {observer.disconnect(); for (const copy of copies.values()) copy.remove(); copies.clear();};
}
