/**
 * @file src/core/translation/resultValidation.ts
 * 文件职责：识别翻译服务误返原文或明显错语种的响应，避免将其当成成功译文。
 * 主要内容：复用语言识别副本排除纯符号、数字和技术标识，并在回显校验副本中进一步遮蔽多段 kebab-case 话题/包名、命名空间及复合分隔符技术 slug，同时按独立词界（保留普通两词连字符词与外部冒号/句点，不把标识符内部 `-`/`.`/`/`/`:` 拆成多个正文词）统计英文正文词，避免无需翻译的技术名称原样返回时误报 UNTRANSLATED_RESPONSE；提供保持字词内容的原样响应比较，供图片入口接受空白、标点边界或 U+200B 包装的原文；仅在既有外语证据下识别原文回显，保留字词、大小写和符号差异，补足中文目标下短标签列表、运算符标签丢词或大小写回显、整段日文及有充分外语证据的长 Latin 正文错语种判定；文档行内正文可在完整原句的既有外语证据下识别普通多词标签原样返回，专名、技术 slug 和单词仍保持保守。
 * 补充边界：可信外语长正文中，少量汉字替换不能掩盖大量保留的 Latin 原词，阿拉伯正文丢空格也不能冒充中文译文；成对外语引文、短名称与完整槽标记代码不作为新增拒绝证据，标记之间的正文仍参与判定。
 * 模块边界：仅做保守的纯文本判定；不读取配置或缓存、不请求服务，也不改写原文与译文。
 */
import {getChineseScript} from '@/src/core/language/chinese';
import {classifyChineseHan, hasSimplifiedChineseEvidence, hasTraditionalChineseEvidence} from '@/src/core/language/chineseText';
import {isLanguageCodeMatch} from '@/src/core/language/codes';
import {identifyTextLanguage} from '@/src/core/language/identify';
import {segmentScriptWords} from '@/src/core/language/scripts';
import {createLanguageDetectionCopy} from '@/src/core/language/technicalTokens';

/** 网址、版本、模型编号和纯符号保持原文；旁边有正文的整行仍参与翻译。 */
export function hasTranslatableText(text: string): boolean {
    return /\p{L}/u.test(createLanguageDetectionCopy(text).text);
}

function comparable(value: string): string {
    const length = value.length;
    if (length === 0) return '';
    // 纯 ASCII 且无首尾空白、连续空格、控制字符及冒号时，NFKC 与空白归一为恒等变换。
    if (value.charCodeAt(0) > 0x20 && value.charCodeAt(length - 1) > 0x20) {
        let prevSpace = false;
        let clean = true;
        for (let index = 0; index < length; index += 1) {
            const code = value.charCodeAt(index);
            if (code === 0x20) {
                if (prevSpace) { clean = false; break; }
                prevSpace = true;
                continue;
            }
            prevSpace = false;
            if (code < 0x20 || code === 0x3A || code >= 0x80) {
                clean = false;
                break;
            }
        }
        if (clean) return value;
    }
    // 免费服务有时只把英文标题的冒号换成全角并删去后面的空格。
    return value.normalize('NFKC').replace(/\s*:\s*/gu, ':').replace(/\s+/gu, ' ').trim();
}

function isUnambiguousEchoChar(code: number): boolean {
    return (code >= 0x41 && code <= 0x5A)
        || (code >= 0x61 && code <= 0x7A)
        || (code >= 0x30 && code <= 0x39)
        || (code >= 0x4E00 && code <= 0x9FFF)
        || (code >= 0x3041 && code <= 0x3096)
        || (code >= 0x30A1 && code <= 0x30FA)
        || (code >= 0xAC00 && code <= 0xD7A3);
}

/** 标点只作为分词边界，不能把 a-b 与 ab 合并；U+200B 不改变字词内容。
 * 保留大小写、组合音标、运算符及可能改变字形的 ZWJ/ZWNJ，最终仍由原文的既有外语证据决定是否拒绝。
 */
function echoComparable(value: string): string {
    return value.normalize('NFKC').replace(/\u200b/gu, '')
        .replace(/(?:(?![-*/\\_%&#@:]|!(?=[\p{L}\p{N}_=!(])|\?(?=\s*[\p{L}\p{N}_?.=]))\p{P})+/gu, ' ')
        .replace(/\s+/gu, ' ').trim();
}

/** 仅比较是否保留原字词；边界标点可变化，空响应和删去字词的符号结果不能冒充原样成功。 */
export function isUnchangedTranslationResponse(origin: string, result: string): boolean {
    if (!origin.trim() || !result.trim()) return false;
    if (comparable(origin) === comparable(result)) return true;
    const source = echoComparable(origin);
    return Boolean(source) && source === echoComparable(result);
}

/** 标签列表缺少功能词，统计语言识别通常只能给出不可信的猜测。 */
function isLatinKeywordList(value: string): boolean {
    const tags = value.split(',');
    if (tags.length < 6) return false;
    let readableTags = 0;
    let words = 0;
    for (const tag of tags) {
        const trimmed = tag.trim();
        if (!/^[a-z][a-z_ ]{2,}$/u.test(trimmed)) continue;
        const parts = trimmed.match(/[a-z]{3,}/gu) ?? [];
        if (parts.length === 0) continue;
        readableTags += 1;
        words += parts.length;
    }
    return readableTags >= 6 && words >= 6;
}

/** 职业标题常被语言检测视为不确定；只对明确的通用职位词判定原文回显。 */
function isLatinShortHeading(value: string): boolean {
    const words = value.trim().split(/\s+/u);
    return words.length === 2 && words.every(word => /^[A-Za-z][a-z]{3,}[.!?]?$/u.test(word))
        && /^(?:developer|engineer|designer|manager|analyst|architect|administrator|scientist|researcher|specialist|consultant|programmer|translator|editor|writer|teacher|student|operator|technician)$/iu.test(words[1]);
}

/** 两个首字母大写的词可能是人名、地名或品牌；不能因原样保留就使整段失败。 */
function isPossiblyProperName(value: string): boolean {
    const words = value.trim().split(/\s+/u);
    return words.length === 2 && words.every(word => /^[A-Z][a-z]{2,}$/u.test(word))
        && !isLatinShortHeading(value);
}

/** 运算符是普通可译概念；只补足完整标签及 code 前的开括号槽，不猜测任意英文短语。 */
function isLatinOperatorLabel(value: string): boolean {
    return /^(?:addition|subtraction|multiplication|division|remainder|(?:logical|bitwise) (?:not|and|or|xor))(?:\s+\(\s*\)?)?$/iu.test(value);
}

/** 含假名、谚文或其他非拉丁/非汉字正文且无中文证据时，原样回显到中文目标一定属于未翻译。 */
function hasUntranslatedForeignScriptForChinese(copy: string): boolean {
    const words = segmentScriptWords(copy);
    let foreignLetters = 0;
    let han = '';
    for (const word of words) {
        if (word.script === 'Han') {
            han += word.text;
        } else if (word.script !== 'Latin' && !(word.script === 'Greek' && word.letters === 1)) {
            foreignLetters += word.letters;
        }
    }
    if (foreignLetters < 2) return false;
    if (hasSimplifiedChineseEvidence(han) || hasTraditionalChineseEvidence(han)) return false;
    return !copy.split(/[^\p{Script=Han}\p{P}\p{Z}\p{N}\s]+/u)
        .some(passage => classifyChineseHan(passage) !== undefined);
}

const TECHNICAL_SLUG_TRIGGER = /[-/:]|__/u;
const TECHNICAL_SLUG_CANDIDATE = /(?<![\p{L}\p{N}_-])(?:--?|\/)?[A-Za-z0-9]+(?:(?:--|__|::|[-/.:])[A-Za-z0-9]+)+(?![\p{L}\p{N}_-])/gu;
const LOWERCASE_PROSE_WORD = /(?<![A-Za-z0-9_-])(?<![A-Za-z0-9][/.:])(?:[a-z]{3,}(?:-[a-z]{2,})?|[a-z]{2}-[a-z]{3,})(?![A-Za-z0-9_-])(?![/.:][A-Za-z0-9])/gu;
const INLINE_ENGLISH_WORD = /(?<![A-Za-z0-9_-])(?<![A-Za-z0-9][/.:])(?:[A-Za-z]{3,}(?:-[A-Za-z]{2,})?|[A-Za-z]{2}-[A-Za-z]{3,})(?![A-Za-z0-9_-])(?![/.:][A-Za-z0-9])/gu;

/** 仅识别多段 kebab-case、命名空间、BEM 及复合分隔符技术标识；普通两词连字符词与单冒号/单点误连正文保持原样。 */
function isTechnicalSlugToken(token: string): boolean {
    if (token.includes('::') || token.includes('__')) return true;
    const core = token.replace(/^(?:--?|\/)/u, '');
    let hyphens = 0;
    let slashes = token.startsWith('/') ? 1 : 0;
    let colons = 0;
    let dots = 0;
    for (let index = 0; index < core.length; index += 1) {
        const char = core[index];
        if (char === '-') {
            hyphens += 1;
            if (core[index + 1] === '-') index += 1;
        } else if (char === '/') slashes += 1;
        else if (char === ':') colons += 1;
        else if (char === '.') dots += 1;
    }
    if (hyphens >= 2 || colons >= 2) return true;
    return hyphens >= 1 && (slashes >= 1 || colons >= 1 || dots >= 1);
}

/** 仅在回显判定副本中遮蔽多段技术 slug，避免包名、话题标签、分支名与命名空间原样返回时误报未译。 */
function maskTechnicalSlugs(copy: string): string {
    if (!TECHNICAL_SLUG_TRIGGER.test(copy)) return copy;
    return copy.replace(TECHNICAL_SLUG_CANDIDATE, token => (isTechnicalSlugToken(token) ? ' ' : token));
}

/** 拒绝外语正文及英文标题的原文回显；缩写、代码、技术 slug 与部分专名保持保守判定。 */
export function isLikelyUntranslatedResponse(origin: string, result: string, targetLanguage: string): boolean {
    // 受保护的 inline code 不进入 provider 槽，标签经常以开括号结尾。
    // 中文目标下只剩括号或只改英文大小写不算完成，交由既有免费线路降级；
    // 不扩大 hasDistinctTranslation 的展示比较，也不把任意品牌当成漏译。
    const source = comparable(origin);
    const translated = comparable(result);
    const isChineseTarget = Boolean(getChineseScript(targetLanguage));
    let cachedDetectionCopy: string | undefined;
    const detectionCopy = (): string => cachedDetectionCopy ??= createLanguageDetectionCopy(origin).text;
    if (isChineseTarget && isLatinOperatorLabel(source) && /\p{L}/u.test(detectionCopy()) && (
        source.toLowerCase() === translated.toLowerCase() || /^[\p{P}\p{S}\s]+$/u.test(translated)
    )) return true;
    if (!origin.trim()) return false;
    if (source !== translated) {
        if (source.length > 0 && translated.length > 0
            && isUnambiguousEchoChar(source.charCodeAt(0))
            && isUnambiguousEchoChar(translated.charCodeAt(0))
            && source.charCodeAt(0) !== translated.charCodeAt(0)) {
            return false;
        }
        if (echoComparable(origin) !== echoComparable(result)) return false;
    }
    const rawCopy = detectionCopy();
    const echoCopy = maskTechnicalSlugs(rawCopy);
    if (!/\p{L}/u.test(echoCopy)) return false;
    if (isChineseTarget && isPossiblyProperName(origin)) return false;
    const identification = identifyTextLanguage(echoCopy === rawCopy ? origin : echoCopy);
    if (identification.status === 'identified') {
        return !identification.languages.some(language => isLanguageCodeMatch(language, targetLanguage));
    }
    if (isChineseTarget && hasUntranslatedForeignScriptForChinese(echoCopy)) return true;
    return isChineseTarget && !/[\u3400-\u9fff]/u.test(result) && (
        isLatinKeywordList(origin) || isLatinShortHeading(origin) ||
        (echoCopy.match(LOWERCASE_PROSE_WORD) ?? []).length >= 3
    );
}

/** 仅文档行内节点使用完整原句的真实外语证据，不改变其他入口的单段判定。 */
export function isLikelyUntranslatedInlineResponse(origin: string, result: string, targetLanguage: string, sourceContext: string): boolean {
    if (isLikelyUntranslatedResponse(origin, result, targetLanguage)) return true;
    // 短英文节点缺乏独立语言证据；中文目标和完整外语原句均明确时才补足，英文目标不误拒已是英文的标签。
    if (!getChineseScript(targetLanguage) || comparable(origin) !== comparable(result)
        || !isLikelyUntranslatedResponse(sourceContext, sourceContext, targetLanguage)) return false;
    const words = maskTechnicalSlugs(createLanguageDetectionCopy(origin).text).match(INLINE_ENGLISH_WORD) ?? [];
    return words.length >= 2 && words.some(word => /^[a-z]+(?:-[a-z]+)?$/u.test(word))
        && words.slice(1).every(word => !/^[A-Z][a-z]/u.test(word));
}

/** 只补足整段 Latin 外语正文；名称列表、技术标识和短词句不扩大判定。 */
function hasSubstantialLatinProse(value: string): boolean {
    const words = value.match(/\p{Script=Latin}[\p{Script=Latin}\p{M}]*/gu) ?? [];
    // 每词均以 Latin 字母开头；满八词时匹配必非空，数组长度仍按 Unicode 码点计数。
    return words.length >= 8 && words.join('').match(/\p{Script=Latin}/gu)!.length >= 60
        && words.filter(word => /^\p{Ll}[\p{Ll}\p{M}]+$/u.test(word)).length >= 4;
}

function isClearlyForeignLatinProse(
    origin: string,
    result: string,
    targetLanguage: string,
    getOriginLanguage: () => ReturnType<typeof identifyTextLanguage>,
): boolean {
    // 少量中文旁的品牌、引用或技术词保持保守；常见中文结果不额外生成识别副本。
    if (/\p{Script=Han}/u.test(result) || !/\p{Script=Latin}/u.test(result)) return false;
    const source = createLanguageDetectionCopy(origin).text;
    const translated = createLanguageDetectionCopy(result).text;
    if (!hasSubstantialLatinProse(source) || !hasSubstantialLatinProse(translated)) return false;
    const sourceLanguage = getOriginLanguage();
    if (sourceLanguage.status !== 'identified'
        || sourceLanguage.languages.some(language => isLanguageCodeMatch(language, targetLanguage))) return false;
    const resultLanguage = identifyTextLanguage(result);
    return resultLanguage.status === 'identified'
        && !resultLanguage.languages.some(language => isLanguageCodeMatch(language, targetLanguage));
}

/** 引文只从新增残留正文证据中排除；不改动原文、译文或既有回显比较。 */
function outsideQuotedText(value: string): string {
    // Latin 字母之间的弯/直撇号属于词，不能提前结束 L’usage / s'agit 等引文。
    // ASCII 开闭引号还须在词外；未引用正文中的撇号不构成开引号。
    return value.replace(/“[^”]*”|「[^」]*」|『[^』]*』|«[^»]*»|"[^"\n]*"/gu, ' ')
        .replace(/‘(?:[^’]|(?<=[\p{Script=Latin}\p{M}])’(?=[\p{Script=Latin}\p{M}]))*’(?![\p{Script=Latin}\p{M}])/gu, ' ')
        .replace(/(?<![\p{L}\p{N}])'(?:[^'\n]|(?<=[\p{Script=Latin}\p{M}])'(?=[\p{Script=Latin}\p{M}]))*'(?![\p{L}\p{N}])/gu, ' ');
}

/** 仅新残留规则的识别副本排除完整代码标记；不解包、不吞标记之间的正文，也不赋予逐槽语义。 */
function residueDetectionCopy(value: string): string {
    // nonce 在三下划线处停止，避免从损坏标记跨过下一标记；仅完整标准序号及 BEGIN/END 参与遮蔽。
    return createLanguageDetectionCopy(value.replace(/___FLUENTREAD_(?:(?!___)[a-z0-9_-])+?_(?:0|[1-9]\d*)_(?:BEGIN|END)___/giu, ' ')).text;
}

const KANA_CHARACTERS = /[\p{Script=Hiragana}\p{Script=Katakana}ーｰ]/gu;
// UTF-8 Latin-1/多字节序列（0xC2 A1..BF、0xC3 80..BF）被误按 GBK 解码时固定落入这 95 个罕见汉字集合。
const GBK_UTF8_MOJIBAKE_RUN = /[隆垄拢陇楼娄搂篓漏陋芦卢颅庐炉掳卤虏鲁麓碌露路赂鹿潞禄录陆戮驴脌脕脗脙脛脜脝脟脠脡脢脣脤脥脦脧脨脩脪脫脭脮脰脳脴脵脷脹脺脻脼脽脿谩芒茫盲氓忙莽猫茅锚毛矛铆卯茂冒帽貌贸么玫枚梅酶霉煤没眉媒镁每]{6,}/u;
const LATIN1_UTF8_MOJIBAKE_MATCH = /(?:[\u00c2-\u00df][\u0080-\u00bf]|[\u00e0-\u00ef][\u0080-\u00bf]{2})/gu;
const LATIN1_UTF8_MOJIBAKE_TEST = /(?:[\u00c2-\u00df][\u0080-\u00bf]|[\u00e0-\u00ef][\u0080-\u00bf]{2})/u;

/** 识别翻译上游或污染记忆库返回的编码乱码（U+FFFD、UTF-8 误按 GBK/Latin-1 解码），源文自带同类串时不误拒。 */
export function isLikelyCorruptedMojibakeResponse(origin: string, result: string): boolean {
    if (!result) return false;
    if ((result.match(/\uFFFD/gu)?.length ?? 0) >= 2 && !origin.includes('\uFFFD')) return true;
    if (GBK_UTF8_MOJIBAKE_RUN.test(result) && !GBK_UTF8_MOJIBAKE_RUN.test(origin)) return true;
    if ((result.match(LATIN1_UTF8_MOJIBAKE_MATCH)?.length ?? 0) >= 3 && !LATIN1_UTF8_MOJIBAKE_TEST.test(origin)) return true;
    return false;
}

const KANA_SINGLE_CHAR = /[\p{Script=Hiragana}\p{Script=Katakana}ーｰ]/u;
const FOREIGN_RESIDUE_SINGLE_CHAR = /[\p{Script=Arabic}\p{Script=Latin}]/u;

function hasAtLeastForeignResidueChars(value: string, minimum: number): boolean {
    if (value.length < minimum) return false;
    let count = 0;
    for (let index = 0; index < value.length;) {
        const code = value.charCodeAt(index);
        if ((code >= 0x41 && code <= 0x5A) || (code >= 0x61 && code <= 0x7A)) {
            if (++count >= minimum) return true;
            index += 1;
            continue;
        }
        if (code < 0x80 || (code >= 0x3000 && code <= 0x30FF) || (code >= 0x4E00 && code <= 0x9FFF) || (code >= 0xAC00 && code <= 0xD7A3)) {
            index += 1;
            continue;
        }
        const cp = value.codePointAt(index)!;
        const step = cp > 0xFFFF ? 2 : 1;
        if (FOREIGN_RESIDUE_SINGLE_CHAR.test(value.slice(index, index + step)) && ++count >= minimum) return true;
        index += step;
    }
    return false;
}

function hasAtLeastKanaChars(value: string, minimum: number): boolean {
    if (value.length < minimum) return false;
    let count = 0;
    for (let index = 0; index < value.length;) {
        const code = value.charCodeAt(index);
        if (code < 0x3040 || (code >= 0x4E00 && code <= 0x9FFF) || (code >= 0xAC00 && code <= 0xD7A3)) {
            index += 1;
            continue;
        }
        if ((code >= 0x3041 && code <= 0x3096) || (code >= 0x30A1 && code <= 0x30FA) || code === 0x30FC || code === 0xFF70) {
            if (++count >= minimum) return true;
            index += 1;
            continue;
        }
        const cp = value.codePointAt(index)!;
        const step = cp > 0xFFFF ? 2 : 1;
        if (KANA_SINGLE_CHAR.test(value.slice(index, index + step)) && ++count >= minimum) return true;
        index += step;
    }
    return false;
}

const NUMBERED_BIBLIOGRAPHY_ENTRY = /^\[\d+\]\s+\S[\s\S]*\b(?:19|20)\d{2}\b/u;
const BIBLIOGRAPHY_VENUE_MARKER = /\b(?:CoRR,\s*abs\/\d{4}\.\d+|arXiv:\s*\d{4}\.\d+|doi:\s*10\.\d{4,9}\/|In\s+Proceedings\s+of\s+the\b|IEEE\s+Trans\.|ACM\s+Trans\.)/iu;

/** 识别带年份的编号参考文献或显式引文标记条目，避免其合法保留英文作者与篇名被误判为错语种正文。 */
function isAcademicReferenceEntry(text: string): boolean {
    const trimmed = text.trim();
    return NUMBERED_BIBLIOGRAPHY_ENTRY.test(trimmed) || BIBLIOGRAPHY_VENUE_MARKER.test(trimmed);
}

/** 原文归属必须可信，且引文之外仍有大量外语正文；比例不能独立作为错语种依据。 */
function hasDominantForeignResidue(
    origin: string,
    result: string,
    targetLanguage: string,
    getOriginLanguage: () => ReturnType<typeof identifyTextLanguage>,
): boolean {
    if (!hasAtLeastForeignResidueChars(result, 60)) return false;
    if (isAcademicReferenceEntry(origin)) return false;
    const translated = residueDetectionCopy(outsideQuotedText(result));
    const han = (translated.match(/\p{Script=Han}/gu) ?? []).length;
    const arabic = (translated.match(/\p{Script=Arabic}/gu) ?? []).length;
    const latin = (translated.match(/\p{Script=Latin}/gu) ?? []).length;
    // 无汉字的 Latin 正文继续使用原有统计判定，不扩大不确定混合段落。
    if (arabic < 60 && (han === 0 || latin < 60 || latin <= han * 6)) return false;
    const source = residueDetectionCopy(origin);
    const identification = getOriginLanguage();
    if (identification.status !== 'identified'
        || identification.languages.some(language => isLanguageCodeMatch(language, targetLanguage))) return false;
    if (arabic >= 60 && arabic > han * 6 && (source.match(/\p{Script=Arabic}/gu) ?? []).length >= 60) return true;
    if (!hasSubstantialLatinProse(source) || !hasSubstantialLatinProse(translated)) return false;
    // 上面的充分正文检查已保证双方都有至少八个 Latin 词；此处匹配不可能为空。
    const sourceWords = new Set(source.toLowerCase().match(/\p{Script=Latin}[\p{Script=Latin}\p{M}]*/gu)!);
    const retained = translated.toLowerCase().match(/\p{Script=Latin}[\p{Script=Latin}\p{M}]*/gu)!
        .filter(word => sourceWords.has(word));
    return han > 0 && latin > han * 6 && retained.length >= 8
        && retained.join('').length >= Math.max(40, latin / 2);
}

/** 拒绝编码乱码、明确的整段日文、Latin 外语及大量残留的阿拉伯/Latin 正文；名称和有界引文保持保守。 */
export function isClearlyWrongLanguageResponse(origin: string, result: string, targetLanguage: string): boolean {
    if (!origin.trim() || !result.trim()) return false;
    if (isLikelyCorruptedMojibakeResponse(origin, result)) return true;
    if (!getChineseScript(targetLanguage)) return false;
    let cachedOriginLanguage: ReturnType<typeof identifyTextLanguage> | undefined;
    const getOriginLanguage = () => cachedOriginLanguage ??= identifyTextLanguage(origin);
    if (isClearlyForeignLatinProse(origin, result, targetLanguage, getOriginLanguage)) return true;
    if (hasDominantForeignResidue(origin, result, targetLanguage, getOriginLanguage)) return true;
    if (!hasAtLeastKanaChars(result, 16)) return false;
    const unquoted = outsideQuotedText(result);
    const kanaCount = (unquoted.match(KANA_CHARACTERS) ?? []).length;
    if (kanaCount < 16) return false;
    const hanCount = (unquoted.match(/\p{Script=Han}/gu) ?? []).length;
    if (kanaCount * 2 < hanCount) return false;
    const identification = identifyTextLanguage(unquoted);
    if (identification.status === 'identified' && identification.languages.includes('ja')) return true;
    // 夹带英文或个别被简化的汉字时，大量未引用平假名文法词仍明确属于未译日文正文。
    const hiraganaCount = (unquoted.match(/\p{Script=Hiragana}/gu) ?? []).length;
    return hiraganaCount >= 12;
}
