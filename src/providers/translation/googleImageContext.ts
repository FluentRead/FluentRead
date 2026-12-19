/**
 * @file src/providers/translation/googleImageContext.ts
 * 文件职责：为同一图片的 Google HTML 批译提供有界邻文和可核对的位置协议。
 * 主要内容：最多四个相邻完整句子共享段落，标题和残句保持独立；原图确认同栏的短标签可借前后各一行，连续相邻的界面短标签组共享同一段落（最多八项、总长不超过 1200 字符），传输中临时补句号并在对应译文槽恢复原标点形式。保留大小写、编号和拒绝异常响应的契约。
 * 模块边界：纯字符串协议，不发请求、不读取配置、不访问 DOM；取消、缓存与回退由 broker 和 Google adapter 管理，未知的返回形式回退到独立翻译。
 */

const MAX_UI_LABEL_GROUP_SLOTS = 8;
const MAX_INFERRED_UI_LABEL_LENGTH = 44;
const MAX_INFERRED_COLON_LABEL_WORDS = 4;
const PLAIN_LABEL_PATTERN = /^\p{L}+(?:-\p{L}+)*(?: (?:\p{L}+(?:-\p{L}+)*|\d{1,4}))*[:：]?$/u;
const TRAILING_COLON_PATTERN = /[:：]$/u;
const BARE_MEASUREMENT_UNIT_PATTERN = /^(?:mm|cm|km|um|nm|mg|kg|ml|ms|us|ns|px|pt|em|rem|dp|sp|hz|khz|mhz|ghz|db|kb|mb|gb|tb|fps|rpm)$/iu;

function isInferredUiLabel(text: string): boolean {
    if (text.length > MAX_INFERRED_UI_LABEL_LENGTH
        || BARE_MEASUREMENT_UNIT_PATTERN.test(text)
        || !PLAIN_LABEL_PATTERN.test(text)) return false;
    return !TRAILING_COLON_PATTERN.test(text) || text.split(' ').length <= MAX_INFERRED_COLON_LABEL_WORDS;
}

/** 当上游缓存切片导致原图坐标标签槽失效时，从连续短界面标签运行段中保守恢复可共享语境的槽位。 */
export function inferGoogleImageLabelSlots(texts: readonly string[]): number[] {
    const slots: number[] = [];
    let index = 0;
    while (index < texts.length) {
        if (!isInferredUiLabel(texts[index]!)) {
            index += 1;
            continue;
        }
        const start = index;
        while (index < texts.length && isInferredUiLabel(texts[index]!)) index += 1;
        if (index - start >= 2) {
            for (let slotIndex = start; slotIndex < index; slotIndex += 1) slots.push(slotIndex);
        }
    }
    return slots;
}

function boundary(text: string): number {
    const end = text.trimEnd().replace(/["'”’»）)\]】」』]+$/u, '').match(/[.!?。！？؟۔…।॥,，、:：;；]+$/u)?.[0];
    if (!end) return 0;
    if (/[,，、:：;；]$/u.test(end)) return -1;
    return (/[?？؟]/u.test(end) ? 1 : 0) + (/[!！]/u.test(end) ? 2 : 0) || 4;
}

export function createGoogleImageContext(
    texts: readonly string[], escape: (text: string) => string, allowedLabels?: readonly number[],
): {documents: string[]; labelSlots: ReadonlySet<number>} {
    const documents: string[] = [];
    const allowed = new Set(allowedLabels);
    const labelSlots = new Set<number>();
    const render = (index: number, text: string) => `<span data-fr-slot="${index}">${escape(text)}</span>`;
    let rows: string[] = [], characters = 0;
    const flush = () => {
        if (rows.length) documents.push(`<p>${rows.join(' ')}</p>`);
        rows = []; characters = 0;
    };
    const isEligibleUiLabel = (slotIndex: number) =>
        slotIndex < texts.length && allowed.has(slotIndex) && PLAIN_LABEL_PATTERN.test(texts[slotIndex]);
    for (let index = 0; index < texts.length; index++) {
        const text = texts[index];
        if (isEligibleUiLabel(index)) {
            const group: number[] = [index];
            let groupChars = text.length + 1;
            while (group.length < MAX_UI_LABEL_GROUP_SLOTS && isEligibleUiLabel(index + group.length)) {
                const candidateIndex = index + group.length;
                const candidateLength = texts[candidateIndex].length + 1;
                if (groupChars + candidateLength > 1200) break;
                group.push(candidateIndex);
                groupChars += candidateLength;
            }
            // 满 8 项且后续恰好只余 1 个相邻短标签（如 9 或 17 项）时，拆为 7+2 避免尾项孤立退化为无语境 pre。
            const tailIndex = index + group.length;
            if (group.length === MAX_UI_LABEL_GROUP_SLOTS
                && isEligibleUiLabel(tailIndex)
                && !isEligibleUiLabel(tailIndex + 1)
                && texts[group[group.length - 1]].length + texts[tailIndex].length + 2 <= 1200) {
                group.pop();
            }
            if (group.length >= 2) {
                flush();
                documents.push(`<p>${group.map(slotIndex => render(
                    slotIndex,
                    TRAILING_COLON_PATTERN.test(texts[slotIndex]) ? texts[slotIndex] : `${texts[slotIndex]}.`,
                )).join(' ')}</p>`);
                for (const slotIndex of group) labelSlots.add(slotIndex);
                index += group.length - 1;
                continue;
            }
        }
        if (allowed.has(index + 1) && index + 2 < texts.length) {
            const label = texts[index + 1], after = texts[index + 2];
            if (boundary(text) > 0 && boundary(label) === 0 && PLAIN_LABEL_PATTERN.test(label) && boundary(after) > 0
                && text.length + label.length + after.length + 1 <= 1200 && !/[\r\n]/u.test(text + label + after)) {
                flush();
                const chosen = [render(index, text), render(index + 1, label + '.'), render(index + 2, after)];
                documents.push(`<p>${chosen.join(' ')}</p>`);
                labelSlots.add(index + 1);
                index += 2;
                continue;
            }
        }
        const row = render(index, text);
        if (boundary(text) <= 0 || /[\r\n]/u.test(text)) {
            flush(); documents.push(`<pre>${row}</pre>`);
        } else {
            if (rows.length === 4 || characters + text.length > 1200) flush();
            rows.push(row); characters += text.length;
        }
    }
    flush();
    return {documents, labelSlots};
}

export function parseGoogleImageContext(
    documents: readonly string[], texts: readonly string[], decode: (text: string) => string, labelSlots?: ReadonlySet<number>,
): string[] {
    const translated = new Map<number, string>();
    const invalid = () => {throw new Error('图片批译的槽位或句末边界异常');};
    for (const document of documents) {
        const body = document.match(/^<(p|pre)>([\s\S]*)<\/\1>$/u);
        if (!body) invalid();
        const rest = body![2].replace(/<span data-fr-slot="(0|[1-9][0-9]*)">([^<>]*)<\/span>/gu, (_, slot: string, encoded: string) => {
            const index = Number(slot);
            const decoded = decode(encoded);
            const value = labelSlots?.has(index) ? decoded.trimEnd().replace(/[.。]$/u, '') : decoded;
            if (index >= texts.length || translated.has(index) || !value.trim() || boundary(texts[index]) !== boundary(value)) invalid();
            translated.set(index, value);
            return '';
        });
        if (rest.trim()) invalid();
    }
    if (translated.size !== texts.length) invalid();
    return texts.map((_, index) => translated.get(index)!);
}
