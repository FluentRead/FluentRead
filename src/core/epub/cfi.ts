/**
 * @file src/core/epub/cfi.ts
 * 文件职责：实现零外部依赖的 IDPF EPUB CFI 1.1 纯算法引擎，提供词法状态机解析、规范格式化、序关系比较以及面向章节 DOM 的生成与容错解析回退。
 * 主要内容：支持单点与区间 CFI（含 `/6/<step>[id]!` spine 间接跳转、偶元素/奇文本步进、`:offset` 字符偏移、`;s=a|b` 偏向断言、`[before,after]` 文本断言与 `^` 字符转义）；提供基于 spine 索引与段序号的确定性 CFI 生成、基于结构化 DOM 节点的反向构造与带 ID 断言修复和祖先回退的解析算法。
 * 模块边界：本文件属于 core 纯算法层，不导入浏览器全局对象、WXT、Vue 或任何第三方库；对 DOM 的读写均通过最小结构接口注入，便于在无 DOM 环境中实现 100% 四维单测覆盖。
 */

export const EPUB_CFI_MAX_LENGTH = 1024;

export interface EpubCfiStep {
    readonly index: number;
    readonly id?: string;
}

export interface EpubCfiAssertion {
    readonly before?: string;
    readonly after?: string;
}

export interface EpubCfiTerminus {
    readonly offset?: number;
    readonly side?: 'a' | 'b';
    readonly assertion?: EpubCfiAssertion;
}

export interface EpubCfiPath {
    readonly spineIndex: number;
    readonly spineIdRef?: string;
    readonly steps: readonly EpubCfiStep[];
    readonly terminus?: EpubCfiTerminus;
}

export interface EpubCfiLocation {
    readonly raw: string;
    readonly start: EpubCfiPath;
    readonly end?: EpubCfiPath;
}

/** 面向纯算法与真实 DOM 共用的最小节点接口（nodeType: 1=Element, 3=Text）。 */
export interface EpubCfiDomNode {
    readonly nodeType: number;
    readonly id?: string;
    readonly parentNode: EpubCfiDomNode | null;
    readonly childNodes: ArrayLike<EpubCfiDomNode>;
    readonly nodeValue?: string | null;
}

export interface ResolvedEpubCfiDomTarget {
    readonly node: EpubCfiDomNode;
    readonly offset: number;
    readonly fallback: boolean;
}

const SPECIAL_ASSERTION_CHARS = /([\^[\](),;=])/gu;

/** 按 IDPF EPUB CFI 1.1 规则转义断言内的保留字符。 */
export function escapeEpubCfiAssertion(value: string): string {
    return value.replace(SPECIAL_ASSERTION_CHARS, '^$1');
}

interface ParsedLocalPath {
    readonly steps: EpubCfiStep[];
    readonly terminus?: EpubCfiTerminus;
}

interface BracketContent {
    readonly raw: string;
    readonly nextPos: number;
}

function readBracketGroup(source: string, start: number): BracketContent {
    let pos = start + 1;
    let raw = '';
    for (;;) {
        const ch = source[pos]!;
        if (ch === '^') {
            raw += '^' + source[pos + 1]!;
            pos += 2;
            continue;
        }
        if (ch === ']') {
            return {raw, nextPos: pos + 1};
        }
        raw += ch;
        pos += 1;
    }
}

function unescapeAssertionPart(escaped: string): string {
    let output = '';
    for (let i = 0; i < escaped.length; i += 1) {
        if (escaped[i] === '^') {
            i += 1;
            output += escaped[i]!;
        } else {
            output += escaped[i]!;
        }
    }
    return output;
}

function splitUnescaped(raw: string, delimiter: string): string[] {
    const parts: string[] = [];
    let current = '';
    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i]!;
        if (ch === '^') {
            current += '^' + raw[i + 1]!;
            i += 1;
            continue;
        }
        if (ch === delimiter) {
            parts.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    parts.push(current);
    return parts;
}

function parseTerminusAssertion(raw: string): {side?: 'a' | 'b'; assertion?: EpubCfiAssertion} | null {
    if (!raw) return null;
    const semiParts = splitUnescaped(raw, ';');
    const textPart = semiParts[0]!;
    let side: 'a' | 'b' | undefined;
    for (let i = 1; i < semiParts.length; i += 1) {
        const param = semiParts[i]!;
        if (param === 's=a') side = 'a';
        else if (param === 's=b') side = 'b';
        else return null;
    }
    let assertion: EpubCfiAssertion | undefined;
    if (textPart.length > 0) {
        const commaParts = splitUnescaped(textPart, ',');
        if (commaParts.length > 2) return null;
        const before = commaParts[0] ? unescapeAssertionPart(commaParts[0]) : undefined;
        const after = commaParts[1] ? unescapeAssertionPart(commaParts[1]) : undefined;
        if (before !== undefined || after !== undefined) {
            assertion = {
                ...(before !== undefined ? {before} : {}),
                ...(after !== undefined ? {after} : {}),
            };
        }
    }
    if (side === undefined && assertion === undefined) return null;
    return {
        ...(side !== undefined ? {side} : {}),
        ...(assertion !== undefined ? {assertion} : {}),
    };
}

function readNonNegativeInt(source: string, start: number): {value: number; nextPos: number} | null {
    let pos = start;
    while (pos < source.length && source[pos]! >= '0' && source[pos]! <= '9') pos += 1;
    if (pos === start) return null;
    const digits = source.slice(start, pos);
    if (digits.length > 1 && digits[0] === '0') return null;
    const value = Number(digits);
    if (!Number.isSafeInteger(value)) return null;
    return {value, nextPos: pos};
}

function parseLocalPath(source: string, allowEmptySteps: boolean): ParsedLocalPath | null {
    let pos = 0;
    const steps: EpubCfiStep[] = [];
    while (pos < source.length && source[pos] === '/') {
        pos += 1;
        const parsedIndex = readNonNegativeInt(source, pos);
        if (!parsedIndex || parsedIndex.value < 1) return null;
        pos = parsedIndex.nextPos;
        let id: string | undefined;
        if (source[pos] === '[') {
            // 如果接下来紧跟末尾或断言属于文本偏移后的参数，仅元素步（偶数）允许 ID 断言。
            if (parsedIndex.value % 2 !== 0) return null;
            const group = readBracketGroup(source, pos);
            if (group.raw.length === 0) return null;
            id = unescapeAssertionPart(group.raw);
            pos = group.nextPos;
        }
        steps.push(id !== undefined ? {index: parsedIndex.value, id} : {index: parsedIndex.value});
    }
    if (!allowEmptySteps && steps.length === 0) return null;

    let offset: number | undefined;
    if (source[pos] === ':') {
        pos += 1;
        const parsedOffset = readNonNegativeInt(source, pos);
        if (!parsedOffset) return null;
        offset = parsedOffset.value;
        pos = parsedOffset.nextPos;
    }

    let side: 'a' | 'b' | undefined;
    let assertion: EpubCfiAssertion | undefined;
    if (source[pos] === '[') {
        const group = readBracketGroup(source, pos);
        const parsed = parseTerminusAssertion(group.raw);
        if (!parsed) return null;
        side = parsed.side;
        assertion = parsed.assertion;
        pos = group.nextPos;
    }

    if (pos !== source.length) return null;
    const terminus: EpubCfiTerminus | undefined = offset !== undefined || side !== undefined || assertion !== undefined
        ? {
            ...(offset !== undefined ? {offset} : {}),
            ...(side !== undefined ? {side} : {}),
            ...(assertion !== undefined ? {assertion} : {}),
        }
        : undefined;
    return terminus ? {steps, terminus} : {steps};
}

function splitTopLevelCommas(body: string): string[] | null {
    const parts: string[] = [];
    let current = '';
    let inBracket = false;
    for (let i = 0; i < body.length; i += 1) {
        const ch = body[i]!;
        if (ch === '^') {
            if (i + 1 >= body.length) return null;
            current += '^' + body[i + 1]!;
            i += 1;
            continue;
        }
        if (ch === '[') {
            inBracket = true;
            current += ch;
            continue;
        }
        if (ch === ']') {
            inBracket = false;
            current += ch;
            continue;
        }
        if (ch === ',' && !inBracket) {
            parts.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    if (inBracket) return null;
    parts.push(current);
    return parts;
}

function findTopLevelBang(prefix: string): number {
    let inBracket = false;
    for (let i = 0; i < prefix.length; i += 1) {
        const ch = prefix[i]!;
        if (ch === '^') {
            i += 1;
            continue;
        }
        if (ch === '[') {
            inBracket = true;
            continue;
        }
        if (ch === ']') {
            inBracket = false;
            continue;
        }
        if (ch === '!' && !inBracket) return i;
    }
    return -1;
}

function parseSpinePrefix(prefix: string): {spineIndex: number; spineIdRef?: string; rest: string} | null {
    const bang = findTopLevelBang(prefix);
    if (bang < 0) return null;
    const spinePart = prefix.slice(0, bang);
    const rest = prefix.slice(bang + 1);
    const parsedSpine = parseLocalPath(spinePart, false);
    if (!parsedSpine || parsedSpine.terminus !== undefined || parsedSpine.steps.length !== 2) return null;
    const [spineContainer, spineItem] = parsedSpine.steps;
    if (spineContainer!.index !== 6 || spineItem!.index < 2 || spineItem!.index % 2 !== 0) return null;
    return {
        spineIndex: spineItem!.index / 2 - 1,
        ...(spineItem!.id !== undefined ? {spineIdRef: spineItem!.id} : {}),
        rest,
    };
}

/** 解析规范 EPUB CFI 1.1 字符串（支持单点与 `,start,end` 范围）；格式非法或超长时返回 null。 */
export function parseEpubCfi(raw: string): EpubCfiLocation | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > EPUB_CFI_MAX_LENGTH) return null;
    if (!trimmed.startsWith('epubcfi(') || !trimmed.endsWith(')')) return null;
    const body = trimmed.slice(8, -1);
    if (!body) return null;

    const rangeParts = splitTopLevelCommas(body);
    if (!rangeParts || (rangeParts.length !== 1 && rangeParts.length !== 3)) return null;

    const spine = parseSpinePrefix(rangeParts[0]!);
    if (!spine) return null;

    if (rangeParts.length === 1) {
        const local = parseLocalPath(spine.rest, false);
        if (!local) return null;
        return {
            raw: trimmed,
            start: {
                spineIndex: spine.spineIndex,
                ...(spine.spineIdRef !== undefined ? {spineIdRef: spine.spineIdRef} : {}),
                steps: local.steps,
                ...(local.terminus !== undefined ? {terminus: local.terminus} : {}),
            },
        };
    }

    const parent = parseLocalPath(spine.rest, true);
    if (!parent || parent.terminus !== undefined) return null;
    const startSuffix = parseLocalPath(rangeParts[1]!, true);
    const endSuffix = parseLocalPath(rangeParts[2]!, true);
    if (!startSuffix || !endSuffix) return null;
    const startSteps = [...parent.steps, ...startSuffix.steps];
    const endSteps = [...parent.steps, ...endSuffix.steps];
    if (startSteps.length === 0 || endSteps.length === 0) return null;

    return {
        raw: trimmed,
        start: {
            spineIndex: spine.spineIndex,
            ...(spine.spineIdRef !== undefined ? {spineIdRef: spine.spineIdRef} : {}),
            steps: startSteps,
            ...(startSuffix.terminus !== undefined ? {terminus: startSuffix.terminus} : {}),
        },
        end: {
            spineIndex: spine.spineIndex,
            ...(spine.spineIdRef !== undefined ? {spineIdRef: spine.spineIdRef} : {}),
            steps: endSteps,
            ...(endSuffix.terminus !== undefined ? {terminus: endSuffix.terminus} : {}),
        },
    };
}

/** 快速校验未知值是否为合法且在长度上限内的 EPUB CFI 字符串。 */
export function isValidEpubCfi(value: unknown): value is string {
    return typeof value === 'string' && parseEpubCfi(value) !== null;
}

function formatStep(step: EpubCfiStep): string {
    return step.id !== undefined ? `/${step.index}[${escapeEpubCfiAssertion(step.id)}]` : `/${step.index}`;
}

function formatTerminus(terminus: EpubCfiTerminus | undefined): string {
    if (!terminus) return '';
    let result = terminus.offset !== undefined ? `:${terminus.offset}` : '';
    const hasBefore = terminus.assertion?.before !== undefined;
    const hasAfter = terminus.assertion?.after !== undefined;
    const hasText = hasBefore || hasAfter;
    const hasSide = terminus.side !== undefined;
    if (hasText || hasSide) {
        const textPart = hasText
            ? `${hasBefore ? escapeEpubCfiAssertion(terminus.assertion!.before!) : ''}${hasAfter ? `,${escapeEpubCfiAssertion(terminus.assertion!.after!)}` : ''}`
            : '';
        const sidePart = hasSide ? `;s=${terminus.side}` : '';
        result += `[${textPart}${sidePart}]`;
    }
    return result;
}

/** 将结构化单点或范围路径序列化为规范 `epubcfi(...)` 字符串。 */
export function formatEpubCfi(location: {readonly start: EpubCfiPath; readonly end?: EpubCfiPath}): string {
    const {start, end} = location;
    const spineStep = (start.spineIndex + 1) * 2;
    const spinePart = `/6/${spineStep}${start.spineIdRef !== undefined ? `[${escapeEpubCfiAssertion(start.spineIdRef)}]` : ''}!`;
    if (!end || end.spineIndex !== start.spineIndex) {
        const steps = start.steps.map(formatStep).join('');
        return `epubcfi(${spinePart}${steps}${formatTerminus(start.terminus)})`;
    }
    let common = 0;
    const maxCommon = Math.min(start.steps.length, end.steps.length);
    while (common < maxCommon
        && start.steps[common]!.index === end.steps[common]!.index
        && start.steps[common]!.id === end.steps[common]!.id) {
        common += 1;
    }
    const parentSteps = start.steps.slice(0, common).map(formatStep).join('');
    const startTail = start.steps.slice(common).map(formatStep).join('') + formatTerminus(start.terminus);
    const endTail = end.steps.slice(common).map(formatStep).join('') + formatTerminus(end.terminus);
    return `epubcfi(${spinePart}${parentSteps},${startTail},${endTail})`;
}

/** 为无 DOM 场景（如文档历史/材料恢复）生成按 spine 与段序稳定对齐的 EPUB CFI。 */
export function buildEpubCfiFromSpineSegment(
    spineIndex: number,
    segmentIndexInChapter: number,
    options?: {
        readonly spineIdRef?: string;
        readonly elementId?: string;
        readonly charOffset?: number;
    },
): string {
    const safeSpine = Number.isInteger(spineIndex) && spineIndex >= 0 ? spineIndex : 0;
    const safeSegment = Number.isInteger(segmentIndexInChapter) && segmentIndexInChapter >= 0 ? segmentIndexInChapter : 0;
    const steps: EpubCfiStep[] = [
        {index: 4},
        options?.elementId ? {index: (safeSegment + 1) * 2, id: options.elementId} : {index: (safeSegment + 1) * 2},
    ];
    const hasOffset = typeof options?.charOffset === 'number' && Number.isSafeInteger(options.charOffset) && options.charOffset >= 0;
    if (hasOffset) steps.push({index: 1});
    return formatEpubCfi({
        start: {
            spineIndex: safeSpine,
            ...(options?.spineIdRef ? {spineIdRef: options.spineIdRef} : {}),
            steps,
            ...(hasOffset ? {terminus: {offset: options!.charOffset!}} : {}),
        },
    });
}

function comparePaths(left: EpubCfiPath, right: EpubCfiPath): -1 | 0 | 1 {
    if (left.spineIndex !== right.spineIndex) return left.spineIndex < right.spineIndex ? -1 : 1;
    const minLen = Math.min(left.steps.length, right.steps.length);
    for (let i = 0; i < minLen; i += 1) {
        const a = left.steps[i]!.index;
        const b = right.steps[i]!.index;
        if (a !== b) return a < b ? -1 : 1;
    }
    if (left.steps.length !== right.steps.length) return left.steps.length < right.steps.length ? -1 : 1;
    const leftOffset = left.terminus?.offset ?? 0;
    const rightOffset = right.terminus?.offset ?? 0;
    if (leftOffset !== rightOffset) return leftOffset < rightOffset ? -1 : 1;
    const sideRank = (side?: 'a' | 'b') => (side === 'b' ? -1 : side === 'a' ? 1 : 0);
    const leftSide = sideRank(left.terminus?.side);
    const rightSide = sideRank(right.terminus?.side);
    if (leftSide !== rightSide) return leftSide < rightSide ? -1 : 1;
    return 0;
}

function asLocation(value: string | EpubCfiLocation): EpubCfiLocation | null {
    return typeof value === 'string' ? parseEpubCfi(value) : value;
}

/** 按文档阅读序比较两个 EPUB CFI；任意输入非法时返回 null。 */
export function compareEpubCfi(left: string | EpubCfiLocation, right: string | EpubCfiLocation): -1 | 0 | 1 | null {
    const a = asLocation(left);
    const b = asLocation(right);
    if (!a || !b) return null;
    const startCmp = comparePaths(a.start, b.start);
    if (startCmp !== 0) return startCmp;
    if (!a.end && !b.end) return 0;
    if (!a.end) return -1;
    if (!b.end) return 1;
    return comparePaths(a.end, b.end);
}

function elementChildrenOf(node: EpubCfiDomNode): EpubCfiDomNode[] {
    const list: EpubCfiDomNode[] = [];
    for (let i = 0; i < node.childNodes.length; i += 1) {
        const child = node.childNodes[i]!;
        if (child.nodeType === 1) list.push(child);
    }
    return list;
}

/** 依照 CFI 1.1 规范将父节点下的连续文本节点归并为逻辑文本块（奇数步 1, 3, 5...）。 */
function textChunksOf(parent: EpubCfiDomNode): Array<{readonly step: number; readonly nodes: EpubCfiDomNode[]}> {
    const chunks: Array<{readonly step: number; readonly nodes: EpubCfiDomNode[]}> = [];
    let elementCount = 0;
    let currentNodes: EpubCfiDomNode[] = [];
    const flush = () => {
        if (currentNodes.length > 0) {
            chunks.push({step: elementCount * 2 + 1, nodes: currentNodes});
            currentNodes = [];
        }
    };
    for (let i = 0; i < parent.childNodes.length; i += 1) {
        const child = parent.childNodes[i]!;
        if (child.nodeType === 1) {
            flush();
            elementCount += 1;
        } else if (child.nodeType === 3) {
            currentNodes.push(child);
        }
    }
    flush();
    return chunks;
}

/** 从章节 DOM 根节点与目标节点（元素或文本节点）构造规范 EPUB CFI。 */
export function buildEpubCfiFromDomNode(
    spineIndex: number,
    rootElement: EpubCfiDomNode,
    targetNode: EpubCfiDomNode,
    charOffset?: number,
    spineIdRef?: string,
): string | null {
    if (!Number.isInteger(spineIndex) || spineIndex < 0) return null;
    const steps: EpubCfiStep[] = [];
    let current: EpubCfiDomNode | null = targetNode;
    let mergedOffset = typeof charOffset === 'number' && Number.isSafeInteger(charOffset) && charOffset >= 0 ? charOffset : undefined;

    if (current.nodeType === 3) {
        const parent = current.parentNode;
        if (!parent) return null;
        const chunks = textChunksOf(parent);
        let foundStep: number | undefined;
        let prefixLength = 0;
        for (const chunk of chunks) {
            let chunkOffset = 0;
            for (const textNode of chunk.nodes) {
                if (textNode === current) {
                    foundStep = chunk.step;
                    prefixLength = chunkOffset;
                    break;
                }
                chunkOffset += (textNode.nodeValue ?? '').length;
            }
            if (foundStep !== undefined) break;
        }
        if (foundStep === undefined) return null;
        steps.push({index: foundStep});
        if (mergedOffset !== undefined) mergedOffset += prefixLength;
        current = parent;
    }

    while (current !== rootElement) {
        const parent: EpubCfiDomNode | null = current.parentNode;
        if (!parent) return null;
        const elements = elementChildrenOf(parent);
        const elementIndex = elements.indexOf(current);
        if (elementIndex < 0) return null;
        const id = typeof current.id === 'string' && current.id.length > 0 ? current.id : undefined;
        steps.push(id ? {index: (elementIndex + 1) * 2, id} : {index: (elementIndex + 1) * 2});
        current = parent;
    }

    steps.reverse();
    if (steps.length === 0) steps.push({index: 4});

    return formatEpubCfi({
        start: {
            spineIndex,
            ...(spineIdRef ? {spineIdRef} : {}),
            steps,
            ...(mergedOffset !== undefined ? {terminus: {offset: mergedOffset}} : {}),
        },
    });
}

function findElementById(root: EpubCfiDomNode, id: string): EpubCfiDomNode | null {
    if (root.nodeType === 1 && root.id === id) return root;
    for (let i = 0; i < root.childNodes.length; i += 1) {
        const child = root.childNodes[i]!;
        if (child.nodeType === 1) {
            const match = findElementById(child, id);
            if (match) return match;
        }
    }
    return null;
}

/** 在章节 DOM 树内解析 EPUB CFI；支持元素 ID 断言容错修复、字符偏移钳制与最近祖先降级回退。 */
export function resolveEpubCfiInDom(
    cfi: string | EpubCfiLocation,
    rootElement: EpubCfiDomNode,
): ResolvedEpubCfiDomTarget | null {
    const location = asLocation(cfi);
    if (!location) return null;
    const {steps, terminus} = location.start;
    let current: EpubCfiDomNode = rootElement;
    let fallback = false;

    for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i]!;
        if (step.index % 2 === 0) {
            const elements = elementChildrenOf(current);
            const targetIdx = step.index / 2 - 1;
            const candidate = elements[targetIdx];
            if (candidate && (!step.id || candidate.id === step.id)) {
                current = candidate;
                continue;
            }
            if (step.id) {
                const byId = findElementById(rootElement, step.id);
                if (byId) {
                    current = byId;
                    fallback = true;
                    continue;
                }
            }
            if (candidate) {
                current = candidate;
                fallback = true;
                continue;
            }
            // 目标元素不存在时停留在最近有效祖先节点并诚实标记降级。
            return {node: current, offset: 0, fallback: true};
        }

        // 奇数步：定位逻辑文本块及字符偏移。
        const chunks = textChunksOf(current);
        const chunk = chunks.find(entry => entry.step === step.index);
        if (!chunk) {
            return {node: current, offset: 0, fallback: true};
        }
        const requestedOffset = terminus?.offset ?? 0;
        let remaining = requestedOffset;
        for (const textNode of chunk.nodes) {
            const length = (textNode.nodeValue ?? '').length;
            if (remaining <= length) {
                return {node: textNode, offset: remaining, fallback};
            }
            remaining -= length;
        }
        const lastText = chunk.nodes.at(-1)!;
        return {node: lastText, offset: (lastText.nodeValue ?? '').length, fallback: true};
    }

    return {node: current, offset: terminus?.offset ?? 0, fallback};
}
