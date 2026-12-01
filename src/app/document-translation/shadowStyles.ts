/**
 * @file src/app/document-translation/shadowStyles.ts
 * 文件职责：为文档与 PDF 阅读页中创建的封闭 Shadow Root 提供基础隔离样式与同源页面样式表实时镜像能力。
 * 主要内容：导出文档浮层通用的宿主隔离样式常量，以及按轻量属性/文本签名增量同步 document.head 中 stylesheet 与 style 节点的 mirrorPageStyles 辅助函数；过滤非 STYLE/LINK 变更并通过可取消 queueMicrotask 合并同轮突发变更，卸载时断开 MutationObserver 并移除所有镜像样式节点。
 * 模块边界：纯 DOM 样式镜像辅助模块，不导入 webextension-polyfill、Vue 或任何业务配置与存储服务，确保文档组件与纯 Node DOM 测试均可安全复用。
 */

export const DOCUMENT_SHADOW_FOUNDATION_CSS = ':host{all:initial!important;display:block!important;width:0!important;height:0!important;overflow:visible!important;color-scheme:light dark}*,*::before,*::after{box-sizing:border-box}';

function isStyleOrLinkElement(node: Node | null): boolean {
    if (!node || node.nodeType !== 1) return false;
    const tag = (node as Element).tagName;
    return tag === 'STYLE' || tag === 'LINK';
}

function isStyleMutation(record: MutationRecord): boolean {
    if (record.type === 'childList') {
        for (const node of record.addedNodes) if (isStyleOrLinkElement(node)) return true;
        for (const node of record.removedNodes) if (isStyleOrLinkElement(node)) return true;
        return isStyleOrLinkElement(record.target);
    }
    const target = record.target.nodeType === 1 ? record.target : record.target.parentNode;
    return isStyleOrLinkElement(target);
}

function styleNodeSignature(element: Element): string {
    const attrs = [
        element.tagName,
        element.getAttribute('rel'),
        element.getAttribute('href'),
        element.getAttribute('media'),
        element.hasAttribute('disabled'),
    ].join('\u0000');
    return element.tagName === 'STYLE' ? `${attrs}\u0000${element.textContent}` : attrs;
}

/** 扩展页面中已有的同源构建样式同时放进 Shadow Root，包含卡片和阅读子组件的 scoped CSS。 */
export function mirrorPageStyles(document: Document, shadow: ShadowRoot): () => void {
    const copies = new Map<Element, {copy: Element; signature: string}>();
    let disposed = false;
    let scheduled = false;
    const sync = () => {
        const orderedOriginals = Array.from(document.head.querySelectorAll('link[rel="stylesheet"],style'));
        const originals = new Set(orderedOriginals);
        for (const [original, entry] of copies) {
            if (!originals.has(original)) {entry.copy.remove(); copies.delete(original);}
        }
        let nextAnchor: Element | null = null;
        for (let index = orderedOriginals.length - 1; index >= 0; index -= 1) {
            const original = orderedOriginals[index]!;
            const signature = styleNodeSignature(original);
            const previous = copies.get(original);
            if (previous && previous.signature === signature) {
                nextAnchor = previous.copy;
                continue;
            }
            const copy = original.cloneNode(true) as Element;
            if (previous) {
                previous.copy.replaceWith(copy);
            } else if (nextAnchor) {
                shadow.insertBefore(copy, nextAnchor);
            } else {
                shadow.append(copy);
            }
            copies.set(original, {copy, signature});
            nextAnchor = copy;
        }
    };
    const scheduleSync = () => {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
            scheduled = false;
            if (!disposed) sync();
        });
    };
    sync();
    // 只重建实际发生变化的样式；过滤非样式节点变更并通过微任务合并同轮突发变更。
    const observer = new MutationObserver(records => {
        if (records.some(isStyleMutation)) scheduleSync();
    });
    observer.observe(document.head, {childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['href', 'rel', 'media', 'disabled']});
    return () => {
        disposed = true;
        observer.disconnect();
        for (const {copy} of copies.values()) copy.remove();
        copies.clear();
    };
}
