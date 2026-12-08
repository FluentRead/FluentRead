/**
 * @file src/core/glossary/protection.ts
 * 文件职责：把原文命中的术语保护为独立占位符，并在翻译结果中原位填回指定译法。
 * 主要内容：共享词边界与大小写规则，规范写法只用于定位并映射回原文，保留未命中字符与空译法的原始写法；长词优先、重复出现独立编号，避开内部槽标记及调用方指定的语法范围，严格检查丢失、重复和未知占位符；可选观察器报告已经接受的匹配供文档纯算法复用，不再扫描正文。
 * 模块边界：纯文本转换，不接触宿主 DOM、存储或翻译服务；译法按字面填入，不再次参与替换。
 * 字面范围：调用方可提供原文范围保护键帽等不适用词边界的字素；既有术语匹配优先，槽标记和排除范围仍不可覆盖。
 * 嵌套恢复：数学/术语保护后再叠加字素保护时，先精确移除原文已有的完整外层标记，再检查未知片段，避免把紧邻段落结束槽的合法标记误判为损坏。
 */
import {findGlossaryMatches} from './match';
import {sha256Hex} from '@/src/shared/function/sha256';
import {findEmojiLiteralRanges} from '@/src/core/translation/emojiLiterals';

export type GlossaryProtectionEntry = Readonly<{source: string; target: string; caseSensitive: boolean}>;
/** 已接受的匹配；范围以送翻文本的 UTF-16 偏移计，条目保留原对象身份。 */
export interface GlossaryProtectedMatch {
    readonly token: string;
    readonly start: number;
    readonly end: number;
    readonly value: string;
    readonly entry: GlossaryProtectionEntry;
}

export class GlossaryPlaceholderError extends Error {
    readonly code = 'GLOSSARY_PLACEHOLDER_INVALID';
    readonly retryable = false;
    constructor() {
        super('翻译服务未完整保留术语、表情符号等受保护内容，请重试或切换翻译服务');
        this.name = 'GlossaryPlaceholderError';
    }
}

const SLOT_MARKER_TEST_RE = /___FLUENTREAD_/iu;
const SLOT_MARKER_SPLIT_RE = /(___FLUENTREAD_[a-z0-9_-]+?_\d+_(?:BEGIN|END)___)/giu;
const FRTERM_TEST_RE = /__FRTERM_/iu;
const FRTERM_LOOSE_RE = /__FRTERM_[a-z0-9_]+/giu;
const FRTERM_KNOWN_RE = /__FRTERM_[a-z0-9_]+?__/giu;

function isAsciiString(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        if (value.charCodeAt(index) >= 0x80) return false;
    }
    return true;
}

function countSubstringOccurrences(haystack: string, needle: string): number {
    let count = 0;
    let index = haystack.indexOf(needle);
    while (index !== -1) {
        count += 1;
        index = haystack.indexOf(needle, index + needle.length);
    }
    return count;
}

/** 免费池在每条候选线路获胜前验证完整标记；丢失、重复或串入别段标记的结果应换线。 */
export function validateGlossaryProtectedTokens(origin: string, result: unknown, tokens?: readonly string[]): void {
    if (!tokens?.length) return;
    if (typeof result !== 'string' || tokens.some(token => countSubstringOccurrences(origin, token) !== countSubstringOccurrences(result, token))) {
        throw new GlossaryPlaceholderError();
    }
    // 已知完整标记后的英文属于正文；先按精确身份移除，再检查剩余的未知或损坏标记。
    let remainder = result;
    for (const token of tokens) remainder = remainder.replaceAll(token, '');
    if (FRTERM_TEST_RE.test(remainder) && [...remainder.matchAll(FRTERM_LOOSE_RE)].some(([token]) => !origin.includes(token))) {
        throw new GlossaryPlaceholderError();
    }
}

/** Unicode NFC 除组合附加符外，仅现代 Hangul L/V/T 可跨字母合成。 */
function composesHangul(cluster: string, character: string): boolean {
    const next = character.charCodeAt(0);
    if (next < 0x1161 || next > 0x11c2) return false;
    const normalized = cluster.normalize('NFC');
    const last = normalized.charCodeAt(normalized.length - 1);
    return (last >= 0x1100 && last <= 0x1112 && next >= 0x1161 && next <= 0x1175)
        || (last >= 0xac00 && last <= 0xd7a3 && (last - 0xac00) % 28 === 0 && next >= 0x11a8 && next <= 0x11c2);
}

/** 只为非 NFC 原文建立边界；不可拆开的组合内部没有映射，不能截断并改写半个原字符。 */
function normalizeMatchText(original: string): {text: string; offsets?: (number | undefined)[]} {
    if (isAsciiString(original)) return {text: original};
    const text = original.normalize('NFC');
    if (text === original) return {text};
    const offsets: (number | undefined)[] = [];
    let cluster = '';
    let start = 0;
    let cursor = 0;
    let normalizedCursor = 0;
    const flush = () => {
        const normalized = cluster.normalize('NFC');
        offsets[normalizedCursor] = start;
        if (normalized === cluster) {
            for (let index = 1; index < cluster.length; index += 1) offsets[normalizedCursor + index] = start + index;
        }
        normalizedCursor += normalized.length;
        offsets[normalizedCursor] = cursor;
        start = cursor;
        cluster = '';
    };
    for (const character of original) {
        if (cluster && !/^\p{M}$/u.test(character) && !composesHangul(cluster, character)) flush();
        cluster += character;
        cursor += character.length;
    }
    flush();
    return {text, offsets};
}

export function protectGlossaryText(
    original: string,
    entries: readonly {source: string; target: string; caseSensitive: boolean}[],
    namespace = '0',
    excludedRanges: readonly {start: number; end: number}[] = [],
    onMatch?: (match: GlossaryProtectedMatch) => void,
    literalRanges: readonly {start: number; end: number}[] = [],
) {
    if (!entries.length && !literalRanges.length) {
        return {
            text: original,
            tokens: [] as string[],
            restore(translated: unknown): string {
                if (typeof translated !== 'string') throw new GlossaryPlaceholderError();
                return translated;
            },
        };
    }
    const text = original;
    // 延迟计算 SHA-256 前缀：无术语与字面命中时完全跳过哈希，避免为 0 命中段落付出散列开销。
    let prefix = '';
    const ensurePrefix = (): string => {
        if (!prefix) {
            prefix = `__FRTERM_${sha256Hex(namespace + '\0' + text).slice(0, 12)}_`;
            while (text.includes(prefix)) prefix += 'x';
        }
        return prefix;
    };
    const values = new Map<string, string>();
    const tokenPieces = new Map<string, number>();
    // 延迟扫描 emoji 字素：只有当用户词条实际命中时才计算字素内部禁止截断位。
    let emojiInteriors: Uint8Array | null | undefined;
    const getEmojiInteriors = (): Uint8Array | null => {
        if (emojiInteriors !== undefined) return emojiInteriors;
        const emojiRanges = findEmojiLiteralRanges(original);
        if (!emojiRanges.length) {
            emojiInteriors = null;
            return null;
        }
        const mask = new Uint8Array(original.length + 1);
        for (const range of emojiRanges) mask.fill(1, range.start + 1, range.end);
        emojiInteriors = mask;
        return mask;
    };
    const sortedExcluded = excludedRanges.length > 1
        ? [...excludedRanges].sort((a, b) => a.start - b.start)
        : excludedRanges;
    let excludedCursor = 0;
    const overlapsExcluded = (absStart: number, absEnd: number): boolean => {
        while (excludedCursor < sortedExcluded.length && sortedExcluded[excludedCursor]!.end <= absStart) {
            excludedCursor += 1;
        }
        return excludedCursor < sortedExcluded.length && sortedExcluded[excludedCursor]!.start < absEnd;
    };
    // 槽标记两侧的下划线不属于正文；拆开后短语仍可命中槽的首尾。无槽标记时直接单段扫描，省去正则切分。
    const pieces = SLOT_MARKER_TEST_RE.test(text) ? text.split(SLOT_MARKER_SPLIT_RE) : [text];
    let offset = 0;
    let protectedOffset = 0;
    const protectedText = pieces.map((piece, index) => {
        const pieceOffset = offset;
        offset += piece.length;
        if (index % 2) {protectedOffset += piece.length; return piece;}
        const normalized = normalizeMatchText(piece);
        const rawMatches = entries.length ? findGlossaryMatches(normalized.text, entries) : [];
        const interiors = rawMatches.length ? getEmojiInteriors() : null;
        const occupied = rawMatches.flatMap(range => {
            const start = normalized.offsets ? normalized.offsets[range.start] : range.start;
            const end = normalized.offsets ? normalized.offsets[range.end] : range.end;
            if (start === undefined || end === undefined) return [];
            if (interiors?.[pieceOffset + start] || interiors?.[pieceOffset + end]) return [];
            return [{...range, start, end}];
        });
        let blockedIndex = 0, literalEnd = -1;
        const literals = literalRanges.filter(range => Number.isInteger(range.start) && Number.isInteger(range.end)
            && range.start >= pieceOffset && range.end <= offset && range.start < range.end).sort((a, b) => a.start - b.start)
            .flatMap(range => {
                const start = range.start - pieceOffset, end = range.end - pieceOffset;
                while (occupied[blockedIndex] && occupied[blockedIndex]!.end <= start) blockedIndex++;
                if (start < literalEnd || occupied[blockedIndex] && occupied[blockedIndex]!.start < end) return [];
                literalEnd = end;
                return [{start, end, entry: {source: piece.slice(start, end), target: '', caseSensitive: true}}];
            });
        const matches = literals.length ? [...occupied, ...literals].sort((a, b) => a.start - b.start) : occupied;
        if (!matches.length) {
            protectedOffset += piece.length;
            return piece;
        }
        let cursor = 0;
        let output = '';
        for (const range of matches) {
            const {start, end} = range;
            if (sortedExcluded.length && overlapsExcluded(pieceOffset + start, pieceOffset + end)) continue;
            const token = `${ensurePrefix()}${values.size}__`;
            const value = range.entry.target || piece.slice(start, end);
            values.set(token, value);
            tokenPieces.set(token, index);
            output += piece.slice(cursor, start);
            if (onMatch) {
                const protectedStart = protectedOffset + output.length;
                onMatch({token, start: protectedStart, end: protectedStart + token.length, value, entry: range.entry});
            }
            output += token;
            cursor = end;
        }
        const result = output + piece.slice(cursor);
        protectedOffset += result.length;
        return result;
    }).join('');
    return {
        text: values.size ? protectedText : original,
        tokens: [...values.keys()],
        restore(translated: unknown): string {
            if (typeof translated !== 'string') throw new GlossaryPlaceholderError();
            if (!values.size) return translated;
            const pattern = new RegExp(`${prefix}\\d+__`, 'gu');
            const counts = new Map<string, number>();
            for (const [token] of translated.matchAll(pattern)) counts.set(token, (counts.get(token) ?? 0) + 1);
            if (counts.size !== values.size || [...values.keys()].some(token => counts.get(token) !== 1)) {
                throw new GlossaryPlaceholderError();
            }
            if (pieces.length > 1) {
                const translatedPieces = translated.split(SLOT_MARKER_SPLIT_RE);
                if (pieces.length !== translatedPieces.length
                    || pieces.some((piece, index) => index % 2 && piece !== translatedPieces[index])
                    || [...tokenPieces].some(([token, index]) => !translatedPieces[index].includes(token))) {
                    throw new GlossaryPlaceholderError();
                }
            }
            // 先确认没有损坏的同前缀标记；单次 callback 替换避免 $&、目标中的标记被再次解释。
            let remainder = translated.replace(pattern, '');
            if (FRTERM_TEST_RE.test(remainder)) {
                for (const [known] of original.matchAll(FRTERM_KNOWN_RE)) remainder = remainder.replaceAll(known, '');
                if (remainder.includes(prefix) || [...remainder.matchAll(FRTERM_LOOSE_RE)]
                    .some(([token]) => !original.includes(token))) throw new GlossaryPlaceholderError();
            }
            return translated.replace(pattern, token => values.get(token)!);
        },
    };
}
