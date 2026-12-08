/**
 * @file src/core/translation/tagMetadata.ts
 * 文件职责：识别网站明确标记的话题标签和分类徽标，作为全文、悬浮和文本快照共用的原文保护边界。
 * 主要内容：匹配标准 rel=tag 链接、Discourse 标签、分类徽标和侧栏标签，以及常见博客和问答标签链接；只核对完整类名与链接语义，不按正文词汇或 URL 片段猜测标签。
 * 模块边界：仅同步读取传入元素，不搜索整页、不缓存可变 DOM、不访问配置或站点目录，也不修改宿主节点。
 */
const TAG_CONTAINER_CLASSES = ['post-tags', 'entry-tags', 'tag-list', 'tags'] as const;

function elementTagName(element: Element): string {
    return String(element.tagName).toLowerCase();
}

function hasTagContainerClass(element: Element): boolean {
    const classList = element.classList;
    if (classList.length === 0) return false;
    for (let index = 0; index < TAG_CONTAINER_CLASSES.length; index += 1) {
        if (classList.contains(TAG_CONTAINER_CLASSES[index]!)) return true;
    }
    return false;
}

function hasRelTagToken(rel: string | null): boolean {
    if (!rel) return false;
    const len = rel.length;
    let index = 0;
    while (index < len) {
        while (index < len && rel.charCodeAt(index) <= 0x20) index += 1;
        const start = index;
        while (index < len && rel.charCodeAt(index) > 0x20) index += 1;
        if (index - start === 3
            && (rel.charCodeAt(start) | 32) === 0x74
            && (rel.charCodeAt(start + 1) | 32) === 0x61
            && (rel.charCodeAt(start + 2) | 32) === 0x67) {
            return true;
        }
    }
    return false;
}

function hasAncestorWithId(element: Element | null, id: string): boolean {
    let current = element;
    while (current) {
        if (current.getAttribute('id') === id) return true;
        current = current.parentElement;
    }
    return false;
}

/** 只识别当前元素；后代和开放 ShadowRoot 的继承由现有 composed-tree 守卫负责。 */
export function isTagMetadataElement(element: Element): boolean {
    const classList = element.classList;
    const hasClasses = classList.length > 0;
    if (hasClasses) {
        if (classList.contains('discourse-tags') || classList.contains('discourse-tag')) return true;
        if (classList.contains('badge-category')) {
            const parent = element.parentElement;
            if (parent && elementTagName(parent) === 'a' && parent.hasAttribute('href')
                && parent.classList.contains('badge-wrapper')) {
                return true;
            }
        }
    }
    if (elementTagName(element) !== 'a' || !element.hasAttribute('href')) return false;
    if (hasClasses) {
        if (classList.contains('post-tag') || classList.contains('s-tag')
            || classList.contains('tag') || classList.contains('badge-category__wrapper')) {
            return true;
        }
        if (classList.contains('sidebar-section-link')
            && hasAncestorWithId(element.parentElement, 'sidebar-section-content-tags')) {
            return true;
        }
    }
    if (hasRelTagToken(element.getAttribute('rel'))) return true;
    const parent = element.parentElement;
    if (!parent) return false;
    if (hasTagContainerClass(parent)) return true;
    return elementTagName(parent) === 'li' && parent.parentElement !== null
        && hasTagContainerClass(parent.parentElement);
}
