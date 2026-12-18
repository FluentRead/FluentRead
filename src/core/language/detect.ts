/**
 * @file src/core/language/detect.ts
 *
 * 文件职责：提供各翻译入口共用的语言判断公开 API，把与目标无关的文本识别结论和配置中的目标语言、排除语言按同一规则比较。
 * 主要内容：detectlang 返回规范语言代码，可信识别优先、否则给出统计最佳猜测或混合正文的 franc-min 整体排序，普通话无法确定简繁时返回 cmn、没有正文证据时返回 und；classifyTranslationSkipReason 精确区分同目标语言（same-target）、排除语言（excluded-language）与无字母空文本（empty）跳过原因，shouldSkipTranslationForTarget 复用同一判定逻辑并保留热路径零数组分配；detectChineseScript 报告可信的单一中文书写体系；划词与翻译卡片额外按纯 Han 选区跳过中文目标；从 confidence.ts 转出 Chrome 现代语言检测的最低置信度边界。可核对的公开符号包括 detectlang、classifyTranslationSkipReason、shouldSkipTranslationForTarget、isTextInLanguage、detectChineseScript、shouldSkipChineseSelection、MIN_CHROME_LANGUAGE_CONFIDENCE；shouldSkipChineseTargetParagraph 为全文翻译的中文目标段落提供独立的保留原文预检，中文夹英文术语等混合识别的段落不再送翻；夹有独立英文句子的段落仍送翻。
 * 模块边界：本文件属于 core 领域层，只组合 identify.ts 与 codes.ts 的纯规则，并保留 confidence.ts 的同名阈值出口；不读取浏览器存储、页面 lang 或配置，不发起网络请求，也不挂载 Vue/WXT 入口，是否强制翻译等交互语义由调用方决定。
 */

import {franc} from 'franc-min';
import {getChineseScript, type ChineseScript} from './chinese';
import {hasOppositeChineseScriptForms} from './chineseText';
import {isLanguageCodeMatch, normalizeDetectedLanguageCode, normalizeLanguageCode} from './codes';
import {hasStandaloneLatinProse, identifyTextLanguage} from './identify';
import {STATISTICAL_SCRIPT_LANGUAGES} from './lexicon';
import {SCRIPT_UNIQUE_LANGUAGES, segmentScriptWords, type WritingScript} from './scripts';
import {STATISTICAL_THRESHOLDS} from './statistical';
import {createLanguageDetectionCopy} from './technicalTokens';

export {MIN_CHROME_LANGUAGE_CONFIDENCE} from './confidence';

const STATISTICAL_SCRIPTS_SET = new Set<WritingScript>(['Latin', 'Cyrillic', 'Arabic', 'Devanagari']);

const SCRIPT_BIT = {
    Latin: 1 << 0,
    Han: 1 << 1,
    Kana: 1 << 2,
    Hangul: 1 << 3,
    Cyrillic: 1 << 4,
    Arabic: 1 << 5,
    Devanagari: 1 << 6,
    OtherUnique: 1 << 7,
} as const;

const LANGUAGE_TO_REQUIRED_SCRIPT_MASK = (() => {
    const map = new Map<string, number>([
        ['zh-Hans', SCRIPT_BIT.Han],
        ['zh-Hant', SCRIPT_BIT.Han],
        ['ja', SCRIPT_BIT.Kana],
        ['ko', SCRIPT_BIT.Hangul],
    ]);
    for (const lang of STATISTICAL_SCRIPT_LANGUAGES.Latin) map.set(lang, SCRIPT_BIT.Latin);
    for (const lang of STATISTICAL_SCRIPT_LANGUAGES.Cyrillic) map.set(lang, SCRIPT_BIT.Cyrillic);
    for (const lang of STATISTICAL_SCRIPT_LANGUAGES.Arabic) map.set(lang, SCRIPT_BIT.Arabic);
    for (const lang of STATISTICAL_SCRIPT_LANGUAGES.Devanagari) map.set(lang, SCRIPT_BIT.Devanagari);
    for (const lang of Object.values(SCRIPT_UNIQUE_LANGUAGES)) {
        map.set(lang!, SCRIPT_BIT.OtherUnique);
    }
    return map;
})();

let cachedMaskTarget = '';
let cachedMaskExcludedKey = '';
let cachedSkipMask = 0;
let hasCachedSkipMask = false;

/**
 * 解析目标语言与排除语言共同需要的文字位掩码；任一合法但未收录语言 fail-closed 返回 -1。
 * 空代码或裸 zh 永不命中 isLanguageCodeMatch，不增加任何文字位。
 */
function resolveSkipScriptMask(targetLanguage: string, excludedLanguages: readonly string[]): number {
    const excludedKey = excludedLanguages.length === 0 ? '' : excludedLanguages.join('\0');
    if (hasCachedSkipMask && targetLanguage === cachedMaskTarget && excludedKey === cachedMaskExcludedKey) {
        return cachedSkipMask;
    }
    let mask = 0;
    const include = (raw: string): boolean => {
        const canonical = normalizeLanguageCode(raw);
        if (!canonical || canonical === 'zh') return true;
        const bit = LANGUAGE_TO_REQUIRED_SCRIPT_MASK.get(canonical);
        if (bit === undefined) return false;
        mask |= bit;
        return true;
    };
    let resolved = include(targetLanguage) ? mask : -1;
    if (resolved >= 0) {
        for (const excluded of excludedLanguages) {
            if (!include(excluded)) {
                resolved = -1;
                break;
            }
        }
        if (resolved >= 0) resolved = mask;
    }
    cachedMaskTarget = targetLanguage;
    cachedMaskExcludedKey = excludedKey;
    cachedSkipMask = resolved;
    hasCachedSkipMask = true;
    return resolved;
}

/**
 * 单遍 UTF-16 文字掩码快路径：
 * - 遇到未覆盖的非 ASCII 码点（补充平面、希腊/泰文/组合符号/表情等）或配置包含其他单一文字语言时 fail-closed 返回 undefined；
 * - 无任何字母时直接判定 empty → true；
 * - 文本文字与目标/排除语言文字集合完全不相交时直接返回 false，跳过整条统计与 franc-min 流水线。
 */
function tryFastSkipDecision(
    origin: string,
    targetLanguage: string,
    excludedLanguages: readonly string[],
): boolean | undefined {
    const skipMask = resolveSkipScriptMask(targetLanguage, excludedLanguages);
    if (skipMask < 0 || (skipMask & SCRIPT_BIT.OtherUnique) !== 0) return undefined;
    let hasLetter = false;
    let sawScript = 0;
    for (let i = 0; i < origin.length; i += 1) {
        const c = origin.charCodeAt(i);
        if (c < 0x80) {
            if ((c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A)) {
                hasLetter = true;
                sawScript |= SCRIPT_BIT.Latin;
            }
        } else if (c >= 0x4E00 && c <= 0x9FFF) {
            hasLetter = true;
            sawScript |= SCRIPT_BIT.Han;
        } else if ((c >= 0x3041 && c <= 0x3096) || (c >= 0x30A1 && c <= 0x30FA) || c === 0x30FC || c === 0xFF70) {
            hasLetter = true;
            sawScript |= SCRIPT_BIT.Kana;
        } else if (c >= 0xAC00 && c <= 0xD7A3) {
            hasLetter = true;
            sawScript |= SCRIPT_BIT.Hangul;
        } else if (c >= 0x0400 && c <= 0x045F) {
            hasLetter = true;
            sawScript |= SCRIPT_BIT.Cyrillic;
        } else if (c >= 0x0621 && c <= 0x064A) {
            hasLetter = true;
            sawScript |= SCRIPT_BIT.Arabic;
        } else if (c >= 0x0904 && c <= 0x0939) {
            hasLetter = true;
            sawScript |= SCRIPT_BIT.Devanagari;
        } else if (((c >= 0x00C0 && c <= 0x024F) && c !== 0x00D7 && c !== 0x00F7) || (c >= 0x1E00 && c <= 0x1EFF)) {
            hasLetter = true;
            sawScript |= SCRIPT_BIT.Latin;
        } else if (
            (c >= 0x2000 && c <= 0x206F)
            || (c >= 0x3000 && c <= 0x303F)
            || (c >= 0xFF00 && c <= 0xFF0F)
            || (c >= 0xFF1A && c <= 0xFF20)
        ) {
            // 常见通用/中日韩/全角标点与空格，不含字母
        } else {
            return undefined;
        }
        if ((sawScript & skipMask) !== 0) return undefined;
    }
    return !hasLetter;
}

/**
 * 返回文本的规范语言代码。可信识别结果优先；否则使用统计最佳猜测，供朗读音色、本地模型源语言等
 * 需要猜测的场景使用。普通话书写体系不明确时返回 cmn，无法识别返回 und。该结果不能单独作为跳过依据。
 */
export function detectlang(origin: string): string {
    const identification = identifyTextLanguage(origin);
    if (identification.status === 'identified') {
        return identification.languages.length === 1 ? identification.languages[0]! : 'cmn';
    }
    if (identification.bestGuess && identification.bestGuess !== 'zh') return identification.bestGuess;
    if (identification.status === 'empty') return 'und';
    // 只有标识符、名称或无法统计的文字时没有可用猜测；混合正文或过短统计词段退回 franc 猜测。
    if (identification.status === 'unknown' && identification.bestGuess === undefined) {
        const words = segmentScriptWords(createLanguageDetectionCopy(origin).text);
        if (words.length === 0) return 'und';
        const firstScript = words[0]!.script;
        let letters = 0;
        let singleStatistical = STATISTICAL_SCRIPTS_SET.has(firstScript);
        for (const word of words) {
            letters += word.letters;
            if (word.script !== firstScript) singleStatistical = false;
        }
        if (!singleStatistical || (words.length >= STATISTICAL_THRESHOLDS.minWords && letters >= STATISTICAL_THRESHOLDS.minLetters)) {
            return 'und';
        }
    }
    const detected = franc(origin, {minLength: 0});
    const normalized = normalizeDetectedLanguageCode(detected);
    if (normalized === 'zh') return 'cmn';
    return normalized || 'und';
}

/** 文本是否被可信识别为指定配置语言；简繁同形的中文同时属于简体与繁体目标。 */
export function isTextInLanguage(origin: string, language: string): boolean {
    const identification = identifyTextLanguage(origin);
    return identification.status === 'identified'
        && identification.languages.some(detected => isLanguageCodeMatch(detected, language));
}

export type TranslationSkipReason = 'same-target' | 'excluded-language' | 'empty';

/**
 * 同语言预检归因：精确区分无字母空文本、与目标语言一致以及命中排除语言三种跳过原因。
 * 未知、短歧义词、专有名词、纯共享汉字、混合文字和夹带外语句子均返回 null，绝不静默漏译。
 */
export function classifyTranslationSkipReason(
    origin: string,
    targetLanguage: string,
    excludedLanguages: readonly string[] = [],
): TranslationSkipReason | null {
    const fastDecision = tryFastSkipDecision(origin, targetLanguage, excludedLanguages);
    if (fastDecision !== undefined) return fastDecision ? 'empty' : null;
    const identification = identifyTextLanguage(origin);
    if (identification.status === 'empty') return 'empty';
    if (identification.status !== 'identified') return null;
    for (const detected of identification.languages) {
        if (isLanguageCodeMatch(detected, targetLanguage)) return 'same-target';
    }
    for (const detected of identification.languages) {
        for (const excluded of excludedLanguages) {
            if (isLanguageCodeMatch(detected, excluded)) return 'excluded-language';
        }
    }
    return null;
}

/**
 * 同语言预检只能省请求，绝不能让不确定文本静默漏译。目标语言和排除语言共用同一识别结论与代码比较；
 * 没有字母的文本无需翻译；短歧义词、专有名词、纯共享汉字、混合文字和夹带外语句子都返回 false。
 */
export function shouldSkipTranslationForTarget(
    origin: string,
    targetLanguage: string,
    excludedLanguages: readonly string[] = [],
): boolean {
    return classifyTranslationSkipReason(origin, targetLanguage, excludedLanguages) !== null;
}

/**
 * 全文翻译的中文目标段落预检：段落正文含足够汉字、无假名或谚文且不与目标
 * 书写体系的专属字形冲突时直接保留原文，不再发给供应商，避免识别为混合或未知的
 * 中文段落（中文夹英文术语、链接、代码、版权行等 fail-open 文本）被再翻一遍后
 * 双语区域显示两遍中文。八字阈值与 identify.ts 的可信中文正文门槛同源；表情或
 * emoji 开头的评论短句按句末标点放宽到两个汉字，如「🤔🤔🤔移动？」。无句末
 * 标点的两三个汉字短词可能是日文汉字或繁体短语，保持 fail-open 继续翻译；
 * 出现假名或谚文正文的日文、韩文段落仍需翻译；与目标体系相反的简繁字形保留
 * 简繁转换；夹有独立英文句子的段落仍送翻（hasStandaloneLatinProse）；代码、数字与拉丁正文不受影响。本规则只服务整段候选、文本槽与
 * 标题的全文预检，划词、输入框等局部翻译不使用，用户显式请求的局部翻译不受影响。
 */
export function shouldSkipChineseTargetParagraph(origin: string, targetLanguage: string): boolean {
    const targetScript = getChineseScript(targetLanguage);
    if (!targetScript) return false;
    let hanCount = 0;
    let latinCount = 0;
    for (const character of origin) {
        if (/\p{Script=Han}/u.test(character)) {
            hanCount += 1;
        } else if (/\p{Script=Latin}/u.test(character)) {
            latinCount += 1;
        } else if (/\p{L}/u.test(character)) {
            // 日文假名、韩文谚文以及西里尔/阿拉伯/希腊/泰文/天城文等非拉丁外语字母出现时保持 fail-open。
            return false;
        }
    }
    if (hanCount === 0) return false;
    // 仅在不含拉丁字母且有完整句末标点的纯汉字评论/聊天短句中放宽到两个汉字；
    // 夹带外语词的短句（如 "Why study 中国?"）与无标点短词保持八字门槛 fail-open。
    const minimum = latinCount === 0 && (/[？?！!。]$/u).test(origin.trim()) ? 2 : 8;
    if (hanCount < minimum) return false;
    // 夹有独立外语句子的段落仍需翻译：整段重译只会得到一份近乎重复的中文，却丢掉句子本身的译文。
    if (hasStandaloneLatinProse(origin)) return false;
    return !hasOppositeChineseScriptForms(origin, targetScript);
}

/** 只报告有明确中文证据且字形一致的文本，不为简繁同形中文猜测简体或繁体。 */
export function detectChineseScript(value: string): ChineseScript | undefined {
    const identification = identifyTextLanguage(value);
    if (identification.status !== 'identified' || identification.languages.length !== 1) return undefined;
    return getChineseScript(identification.languages[0]!);
}

/**
 * 中文目标下，划词与翻译卡片不为纯汉字选区提供翻译入口，包括短词、简繁汉字和
 * 伴随的标点、数字、表情。只依据选区本身，不让页面语言掩盖其中的外语内容。
 * 这是选区交互规则，不作为通用语言识别结论；外语目标仍允许翻译中文。
 */
export function shouldSkipChineseSelection(origin: string, targetLanguage: string): boolean {
    if (!getChineseScript(targetLanguage)) return false;
    return /\p{Script=Han}/u.test(origin)
        && !/\p{L}/u.test(origin.replace(/\p{Script=Han}/gu, ''));
}
