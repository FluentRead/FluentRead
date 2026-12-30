/**
 * @file src/features/image-translation/core/technicalTokens.ts
 * 文件职责：为图片 OCR 文本与译文提供纯函数技术标记完整性保护，修复路径、URL 与账号句柄中的伪空格，识别需原样保留的纯技术行，并在译后确定性还原被空白拆散的技术标记。
 * 主要内容：导出 `normalizeTechnicalTokenWhitespace`、`isNonTranslatableTechnicalLine`、`extractTechnicalTokens` 与 `restoreCorruptedTechnicalTokens`。
 * 模块边界：纯字符串工具，零 DOM、零网络、零存储依赖；不改写普通自然语言散文空格与 CJK 排版规则。
 */

const URL_SCHEME_SPACE_PATTERN = /(https?:\/\/)[ \t]+(?=[A-Za-z0-9])/giu;
const URL_PATH_SPACE_PATTERN = /https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+(?:[ \t]*\/[ \t]*[A-Za-z0-9._~:@!$&'()*+,;=%-]*(?:[._/-]|\d)[A-Za-z0-9._~:@!$&'()*+,;=%-]*)+/giu;
const UNDERSCORE_SPACE_PATTERN = /(?<=[A-Za-z0-9_])(?:[ \t]+_[ \t]*|_[ \t]+)(?=[A-Za-z0-9_])/gu;
const UNIX_PATH_SPACED_PATTERN = /(?<![A-Za-z0-9_.:/-])\/[ \t]*(?=[A-Za-z0-9._@+-]*[A-Za-z])[A-Za-z0-9._@+-]+(?:[ \t]*\/[ \t]*[A-Za-z0-9._@+-]+)+\/?/gu;
const HANDLE_SPACED_PATTERN = /(?<![A-Za-z0-9_/-])([ru])(?:\/[ \t]+|[ \t]+\/[ \t]*)(?=[A-Za-z0-9_]{2,})/gu;

const PURE_URL_PATTERN = /^(?:https?:\/\/|www\.)\S+$/iu;
const PURE_UNIX_PATH_PATTERN = /^\/[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)+\/?[:;,]?$/u;
const PURE_WINDOWS_PATH_PATTERN = /^[A-Za-z]:\\[A-Za-z0-9._@+-]+(?:\\[A-Za-z0-9._@+-]+)*\\?[:;,]?$/u;
const PURE_HANDLE_PATTERN = /^(?:[ru]\/[A-Za-z0-9_-]{2,}|@[A-Za-z0-9_][A-Za-z0-9_.-]*)$/u;

const TRUNCATED_URL_DELIMITER_END_PATTERN = /(?:https?:\/\/|www\.)\S*[/?#&=._-]$/iu;
const TRUNCATED_URL_EXT_END_PATTERN = /(?:https?:\/\/|www\.)\S*\.[A-Za-z0-9]{1,3}$/iu;
const URL_TAIL_CHARS_PATTERN = /^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/u;
const URL_EXTENSION_TAIL_PATTERN = /^[a-z0-9]{1,6}$/u;

const EXTRACT_URL_PATTERN = /(?:https?:\/\/[A-Za-z0-9]|www\.[A-Za-z0-9])[^\s<>"'`，。、；：！？（）【】《》「」]*/giu;
const EXTRACT_UNIX_PATH_PATTERN = /(?<![A-Za-z0-9_.:/-])\/[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)+\/?/gu;
const EXTRACT_WINDOWS_PATH_PATTERN = /(?<![A-Za-z0-9_])[A-Za-z]:\\[A-Za-z0-9._@+-]+(?:\\[A-Za-z0-9._@+-]+)*\\?/gu;
const EXTRACT_HANDLE_PATTERN = /(?<![A-Za-z0-9_/-])(?:[ru]\/[A-Za-z0-9_-]{2,}|@[A-Za-z0-9_][A-Za-z0-9_.-]*)/gu;

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function isWrappedUrlContinuationTail(candidate: string, previousLineText: string): boolean {
    if (/\s/u.test(candidate) || candidate.length > 64) return false;
    const prevTrimmed = previousLineText.trimEnd();
    if (TRUNCATED_URL_DELIMITER_END_PATTERN.test(prevTrimmed)) {
        return URL_TAIL_CHARS_PATTERN.test(candidate);
    }
    if (TRUNCATED_URL_EXT_END_PATTERN.test(prevTrimmed)) {
        return URL_EXTENSION_TAIL_PATTERN.test(candidate);
    }
    return false;
}

/**
 * 修复 Unix 路径、URL 与标识符/句柄中被 OCR 误插的水平空白（如 `/private/var/ db/...`、`https:// foo.com`、`u/Familiar _Jaguar4489`），
 * 保留普通散文斜杠短语（如 `yes / no`、`and / or`）与 CJK 空格规则。
 */
export function normalizeTechnicalTokenWhitespace(text: string): string {
    if (!/[ \t]/u.test(text) || !/[/_]/u.test(text)) return text;
    return text
        .replace(UNDERSCORE_SPACE_PATTERN, '_')
        .replace(URL_SCHEME_SPACE_PATTERN, '$1')
        .replace(URL_PATH_SPACE_PATTERN, match => match.replace(/[ \t]*\/[ \t]*/gu, '/'))
        .replace(UNIX_PATH_SPACED_PATTERN, match => match.replace(/[ \t]*\/[ \t]*/gu, '/'))
        .replace(HANDLE_SPACED_PATTERN, '$1/');
}

/**
 * 判定是否为需要原样保留、不应送入翻译器的纯技术独立行：
 * 纯 URL、紧跟截断 URL 之后的续行尾片（如 `ml`）、纯 Unix/Windows 文件路径、纯 `r/`、`u/` 或 `@` 句柄。
 */
export function isNonTranslatableTechnicalLine(text: string, previousLineText?: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const candidate = normalizeTechnicalTokenWhitespace(trimmed);
    if (PURE_URL_PATTERN.test(candidate)) return true;
    if (PURE_UNIX_PATH_PATTERN.test(candidate) || PURE_WINDOWS_PATH_PATTERN.test(candidate)) return true;
    if (PURE_HANDLE_PATTERN.test(candidate)) return true;
    return previousLineText !== undefined && isWrappedUrlContinuationTail(candidate, previousLineText);
}

/** 从原文提取去重且保序的技术标记（URL、Unix/Windows 路径及 `r/`、`u/`、`@` 句柄）。 */
export function extractTechnicalTokens(source: string): string[] {
    const normalized = normalizeTechnicalTokenWhitespace(source);
    if (!/[/@\\]/u.test(normalized) && !/\bwww\./iu.test(normalized)) return [];
    const seen = new Set<string>();
    const tokens: string[] = [];
    const add = (raw: string): void => {
        const cleaned = raw.replace(/[.,;:!?)]+$/u, '');
        if (!cleaned || seen.has(cleaned)) return;
        seen.add(cleaned);
        tokens.push(cleaned);
    };
    const remainder = normalized.replace(EXTRACT_URL_PATTERN, match => {
        add(match);
        return ' '.repeat(match.length);
    });
    for (const pattern of [EXTRACT_UNIX_PATH_PATTERN, EXTRACT_WINDOWS_PATH_PATTERN, EXTRACT_HANDLE_PATTERN]) {
        for (const match of remainder.matchAll(pattern)) {
            add(match[0]);
        }
    }
    return tokens;
}

/**
 * 译后确定性保护：若原文中的精确技术标记（>=4 字符）在译文中被空白或换行拆散，则按原样完整还原，不干扰正常散文译文。
 */
export function restoreCorruptedTechnicalTokens(source: string, translated: string): string {
    if (!source || !translated) return translated;
    const tokens = extractTechnicalTokens(source);
    if (tokens.length === 0) return translated;
    let result = translated;
    for (const token of tokens) {
        if (token.length < 4 || result.includes(token)) continue;
        const prefix = /^[A-Za-z0-9]/u.test(token) ? '(?<![A-Za-z0-9])' : '';
        const suffix = /[A-Za-z0-9]$/u.test(token) ? '(?![A-Za-z0-9])' : '';
        const body = Array.from(token, escapeRegExp).join('\\s*');
        result = result.replace(new RegExp(`${prefix}${body}${suffix}`, 'gu'), token);
    }
    return result;
}
