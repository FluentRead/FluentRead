/**
 * @file src/core/paper-index/query.ts
 * 文件职责：提供学术实体索引的位置敏感定义检索、单页归一坐标热区命中查询、引用复制格式化以及阅读位置回跳栈。
 * 主要内容：使用二分查找定位阅读位置之前最近一次显式/启发式定义并在提前出现时诚实标注 definedLater；按面积优先命中单页归一坐标热区；提供有界深度的阅读位置返回栈以支撑 Alt+← 一键回跳。
 * 模块边界：纯函数与无副作用数据结构，仅依赖同目录 types，不操作浏览器历史栈、滚动容器或剪贴板。
 */

import type {
    PaperAnchorHit,
    PaperCitationEntry,
    PaperDefinitionCandidate,
    PaperEntityEntry,
    PaperEntityIndex,
    PaperReadingPosition,
    PaperReadingPositionStack,
    ResolvedPaperDefinition,
} from './types';

function findLastIndexAtOrBefore(sorted: readonly PaperDefinitionCandidate[], orderKey: number): number {
    if (!sorted.length || sorted[0].orderKey > orderKey) return -1;
    let low = 0;
    let high = sorted.length - 1;
    while (low < high) {
        const mid = Math.floor((low + high + 1) / 2);
        if (sorted[mid].orderKey <= orderKey) low = mid;
        else high = mid - 1;
    }
    return low;
}

/**
 * 位置敏感最近定义查询：优先返回当前阅读位置之前（含当前位置）最近一次 explicit 定义；
 * 若此前无显式定义则回退至最近一次 heuristic 定义；若当前位置位于全文首次定义之前，
 * 诚实返回首次定义并附带 `definedLater: true`。
 */
export function resolveNearestDefinition(
    definitions: readonly PaperDefinitionCandidate[],
    currentOrderKey: number,
): ResolvedPaperDefinition | undefined {
    if (!definitions.length) return undefined;
    const sorted = [...definitions].sort((a, b) => a.orderKey - b.orderKey);
    const explicit = sorted.filter(item => item.confidence === 'explicit');
    const explicitIndex = findLastIndexAtOrBefore(explicit, currentOrderKey);
    let primary: PaperDefinitionCandidate;
    let definedLater = false;

    if (explicitIndex >= 0) {
        primary = explicit[explicitIndex]!;
    } else {
        const anyIndex = findLastIndexAtOrBefore(sorted, currentOrderKey);
        if (anyIndex >= 0) {
            primary = sorted[anyIndex]!;
        } else {
            primary = explicit[0] ?? sorted[0]!;
            definedLater = true;
        }
    }

    const otherDefinitions = sorted.filter(item => item !== primary);
    return {primary, definedLater, otherDefinitions};
}

/** 根据实体 ID 从索引中取出对应文献、缩写或符号条目。 */
export function getPaperEntity(index: PaperEntityIndex, entityId: string): PaperEntityEntry | undefined {
    return index.citations.get(entityId) ?? index.acronyms.get(entityId) ?? index.symbols.get(entityId);
}

/** 按页内归一坐标 [0, 1] 查找命中的热区列表，面积更小的精确热区优先排在前面。 */
export function findPaperHitsAtPoint(
    index: PaperEntityIndex,
    pageNumber: number,
    normX: number,
    normY: number,
): PaperAnchorHit[] {
    const pageHits = index.occurrencesByPage.get(pageNumber);
    if (!pageHits?.length) return [];
    const matched = pageHits.filter(hit => {
        const rect = hit.anchor.rect;
        return Boolean(rect)
            && normX >= rect!.x && normX <= rect!.x + rect!.width
            && normY >= rect!.y && normY <= rect!.y + rect!.height;
    });
    return matched.sort((left, right) => {
        const leftArea = left.anchor.rect!.width * left.anchor.rect!.height;
        const rightArea = right.anchor.rect!.width * right.anchor.rect!.height;
        return leftArea - rightArea || left.orderKey - right.orderKey;
    });
}

/** 格式化参考文献条目用于一键复制到剪贴板。 */
export function formatCitationCopyText(entry: PaperCitationEntry): string {
    return entry.rawReference.trim() || entry.citeKey;
}

/** 格式化任意学术实体（文献/缩写/符号）的可读引用与释义摘要。 */
export function formatEntityCopyText(entry: PaperEntityEntry, definition?: PaperDefinitionCandidate): string {
    if (entry.kind === 'citation') return formatCitationCopyText(entry);
    if (entry.kind === 'acronym') {
        return `${entry.acronym} — ${entry.expansion}${definition?.sentence ? `\n${definition.sentence}` : ''}`;
    }
    const label = entry.displayLatex ?? entry.displayText;
    const summary = definition?.expansion ? `${label}: ${definition.expansion}` : label;
    return definition?.sentence ? `${summary}\n${definition.sentence}` : summary;
}

/** 创建有界深度的阅读位置返回栈，用于点击「定位到出处」后支持 `Alt+←` 一键回到原阅读行。 */
export function createReadingPositionStack(maxDepth = 20): PaperReadingPositionStack {
    const cap = Math.max(1, Math.floor(maxDepth));
    const stack: PaperReadingPosition[] = [];

    return {
        push(position) {
            const top = stack.at(-1);
            if (top && top.pageNumber === position.pageNumber
                && Math.abs(top.scrollTop - position.scrollTop) <= 8
                && top.anchorId === position.anchorId) {
                return;
            }
            stack.push({...position});
            while (stack.length > cap) stack.shift();
        },
        pop() {
            return stack.pop();
        },
        peek() {
            return stack.at(-1);
        },
        clear() {
            stack.length = 0;
        },
        size() {
            return stack.length;
        },
        canGoBack() {
            return stack.length > 0;
        },
        entries() {
            return [...stack];
        },
    };
}
