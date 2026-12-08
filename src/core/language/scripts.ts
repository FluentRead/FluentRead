/**
 * @file src/core/language/scripts.ts
 *
 * 文件职责：把识别副本切分为按书写体系归属的字母词段，并给出文字层面的直接语言证据。
 * 主要内容：按 UTF-16 码点顺序扫描文本，对高频 ASCII 拉丁、常用汉字、假名、谚文与西里尔字母走数值快路径，其余码点回退到 Unicode Script 属性统计 Greek、Hebrew、Arabic、印度诸文字、Thai 等词段，每词结束时单次切片避免逐字符拼接，把长音符并入假名、组合符号与零宽连接符并入所在词段；定义只由单一目录语言使用的文字（希腊文、希伯来文、泰文、孟加拉文等）及其少数民族/古典变体反证（意第绪连字、阿萨姆字母、多调希腊文）。可核对的公开符号包括 segmentScriptWords、ScriptWord、WritingScript、SCRIPT_UNIQUE_LANGUAGES、hasScriptUniqueVeto。
 * 模块边界：本文件属于 core 纯算法，只做字符分类，不调用统计检测、不决定中日韩文本语言、不访问配置或浏览器。
 */

export type WritingScript =
    | 'Latin' | 'Cyrillic' | 'Greek' | 'Armenian' | 'Georgian' | 'Hebrew' | 'Arabic' | 'Thaana' | 'Devanagari'
    | 'Bengali' | 'Gurmukhi' | 'Gujarati' | 'Oriya' | 'Tamil' | 'Telugu' | 'Kannada' | 'Malayalam' | 'Sinhala'
    | 'Thai' | 'Lao' | 'Tibetan' | 'Myanmar' | 'Khmer' | 'Ethiopic' | 'Hangul' | 'Kana' | 'Han' | 'Other';

export interface ScriptWord {
    script: WritingScript;
    text: string;
    /** 字母或所在文字组合符号的数量；组合符号计入文字但不单独成词。 */
    letters: number;
    start: number;
    end: number;
}

const SCRIPT_PATTERNS: ReadonlyArray<readonly [WritingScript, RegExp]> = [
    ['Latin', /\p{Script=Latin}/u],
    ['Han', /\p{Script=Han}/u],
    ['Kana', /[\p{Script=Hiragana}\p{Script=Katakana}ーｰ]/u],
    ['Hangul', /\p{Script=Hangul}/u],
    ['Cyrillic', /\p{Script=Cyrillic}/u],
    ['Arabic', /\p{Script=Arabic}/u],
    ['Devanagari', /\p{Script=Devanagari}/u],
    ['Greek', /\p{Script=Greek}/u],
    ['Hebrew', /\p{Script=Hebrew}/u],
    ['Thai', /\p{Script=Thai}/u],
    ['Bengali', /\p{Script=Bengali}/u],
    ['Tamil', /\p{Script=Tamil}/u],
    ['Telugu', /\p{Script=Telugu}/u],
    ['Gujarati', /\p{Script=Gujarati}/u],
    ['Kannada', /\p{Script=Kannada}/u],
    ['Malayalam', /\p{Script=Malayalam}/u],
    ['Gurmukhi', /\p{Script=Gurmukhi}/u],
    ['Sinhala', /\p{Script=Sinhala}/u],
    ['Oriya', /\p{Script=Oriya}/u],
    ['Armenian', /\p{Script=Armenian}/u],
    ['Georgian', /\p{Script=Georgian}/u],
    ['Thaana', /\p{Script=Thaana}/u],
    ['Lao', /\p{Script=Lao}/u],
    ['Tibetan', /\p{Script=Tibetan}/u],
    ['Myanmar', /\p{Script=Myanmar}/u],
    ['Khmer', /\p{Script=Khmer}/u],
    ['Ethiopic', /\p{Script=Ethiopic}/u],
];

const LETTER_PATTERN = /[\p{L}\p{M}]/u;
const COMBINING_MARK_PATTERN = /\p{M}/u;

const SCRIPT_INDEX_LIST: readonly WritingScript[] = [
    ...SCRIPT_PATTERNS.map(([script]) => script),
    'Other',
];
const BMP_ENTRY_NONE = 1;
const BMP_ENTRY_COMBINING_BIT = 0x80;
const BMP_ENTRY_SCRIPT_MASK = 0x7F;
const bmpScriptPages: Array<Uint8Array | undefined> = new Array(256);

function lookupBmpEntry(cp: number): number {
    const pageIndex = cp >>> 8;
    let page = bmpScriptPages[pageIndex];
    if (!page) {
        page = new Uint8Array(256);
        bmpScriptPages[pageIndex] = page;
    }
    const low = cp & 0xFF;
    let entry = page[low]!;
    if (entry !== 0) return entry;
    const character = String.fromCharCode(cp);
    if (!LETTER_PATTERN.test(character)) {
        entry = BMP_ENTRY_NONE;
    } else {
        const combining = COMBINING_MARK_PATTERN.test(character) ? BMP_ENTRY_COMBINING_BIT : 0;
        let scriptCode = 0;
        for (let i = 0; i < SCRIPT_PATTERNS.length; i += 1) {
            if (SCRIPT_PATTERNS[i]![1].test(character)) {
                scriptCode = i + 2;
                break;
            }
        }
        if (scriptCode === 0) {
            scriptCode = combining ? BMP_ENTRY_NONE : SCRIPT_PATTERNS.length + 2;
        }
        entry = scriptCode | combining;
    }
    page[low] = entry;
    return entry;
}

function scriptOfCodePoint(cp: number, value: string, offset: number): WritingScript | undefined {
    if (cp < 0x80) return (cp >= 0x41 && cp <= 0x5A) || (cp >= 0x61 && cp <= 0x7A) ? 'Latin' : undefined;
    if ((cp >= 0x4E00 && cp <= 0x9FFF) || (cp >= 0x3400 && cp <= 0x4DBF)) return 'Han';
    if ((cp >= 0x3041 && cp <= 0x3096) || (cp >= 0x30A1 && cp <= 0x30FA) || cp === 0x30FC || cp === 0xFF70) return 'Kana';
    if (cp >= 0xAC00 && cp <= 0xD7A3) return 'Hangul';
    if (cp >= 0x0400 && cp <= 0x045F) return 'Cyrillic';
    if (cp <= 0xFFFF) {
        const scriptCode = lookupBmpEntry(cp) & BMP_ENTRY_SCRIPT_MASK;
        return scriptCode >= 2 ? SCRIPT_INDEX_LIST[scriptCode - 2]! : undefined;
    }
    const character = value.slice(offset, offset + 2);
    if (!LETTER_PATTERN.test(character)) return undefined;
    for (const [script, pattern] of SCRIPT_PATTERNS) {
        if (pattern.test(character)) return script;
    }
    return COMBINING_MARK_PATTERN.test(character) ? undefined : 'Other';
}

function isCombiningMarkCodePoint(cp: number, value: string, offset: number, end: number): boolean {
    if (cp < 0x0300) return false;
    if (cp <= 0xFFFF) return (lookupBmpEntry(cp) & BMP_ENTRY_COMBINING_BIT) !== 0;
    return COMBINING_MARK_PATTERN.test(value.slice(offset, end));
}

/**
 * 按文字切词：遇到非字母或文字变化即断开；Latin 词内部的撇号保留（aujourd'hui、don't），
 * 继承型组合符号附着在前一个字母上。汉字、假名和谚文按连续字符成段，由调用方计数。
 */
export function segmentScriptWords(value: string): ScriptWord[] {
    const words: ScriptWord[] = [];
    let current: ScriptWord | undefined;
    const length = value.length;
    for (let offset = 0; offset < length;) {
        const cp = value.codePointAt(offset)!;
        const end = offset + (cp > 0xFFFF ? 2 : 1);
        const script = scriptOfCodePoint(cp, value, offset);
        if (!script) {
            if (current) {
                if (current.script === 'Latin' && (cp === 0x27 || cp === 0x2019) && end < length
                    && scriptOfCodePoint(value.codePointAt(end)!, value, end) === 'Latin') {
                    current.end = end;
                    offset = end;
                    continue;
                }
                // 零宽连接符和继承型组合符号归入前一个词；组合符号计入字母数，其他分隔符结束当前词。
                if (cp >= 0x200C && cp <= 0x200D) {
                    current.end = end;
                    offset = end;
                    continue;
                }
                if (isCombiningMarkCodePoint(cp, value, offset, end)) {
                    current.end = end;
                    current.letters += 1;
                    offset = end;
                    continue;
                }
                current.text = value.slice(current.start, current.end);
                current = undefined;
            }
            offset = end;
            continue;
        }
        if (current && current.script === script) {
            current.letters += 1;
            current.end = end;
        } else {
            if (current) current.text = value.slice(current.start, current.end);
            current = {script, text: '', letters: 1, start: offset, end};
            words.push(current);
        }
        offset = end;
    }
    if (current) current.text = value.slice(current.start, current.end);
    return words;
}

/** 在语言目录范围内只由一种语言使用的文字；Myanmar、Ethiopic、Tibetan 承载多种语言，不在此列。 */
export const SCRIPT_UNIQUE_LANGUAGES: Readonly<Partial<Record<WritingScript, string>>> = {
    Greek: 'el', Hebrew: 'he', Thai: 'th', Bengali: 'bn', Gurmukhi: 'pa', Gujarati: 'gu', Oriya: 'or',
    Tamil: 'ta', Telugu: 'te', Kannada: 'kn', Malayalam: 'ml', Sinhala: 'si', Armenian: 'hy', Georgian: 'ka',
    Thaana: 'dv', Lao: 'lo', Khmer: 'km',
};

// 意第绪文连字、阿萨姆文专属字母和多调希腊文不能被当作现代希伯来文、孟加拉文或希腊文。
const SCRIPT_UNIQUE_VETOES: Readonly<Partial<Record<WritingScript, RegExp>>> = {
    Hebrew: /[װ-ײ]|ײַ/u,
    Bengali: /[ৰৱ]/u,
    Greek: /[ἀ-῿]/u,
};

export function hasScriptUniqueVeto(script: WritingScript, text: string): boolean {
    return SCRIPT_UNIQUE_VETOES[script]?.test(text) === true;
}
