/**
 * @file src/features/selection-translation/domain/chinesePinyin.ts
 * 文件职责：判定划词文本是否适合展示汉语拼音注音，并规范化读音引擎返回的带声调拼音文本。
 * 主要内容：限定含汉字且不含假名/韩文、排除明确非中文源语言与粤语等方言及过长段落，避免干扰英文/日文/韩文划词与自定义词典。
 * 模块边界：纯字符串判定与格式化，不加载 pinyin-pro、不访问浏览器或发送消息。
 */
export const MAX_CHINESE_PINYIN_TEXT_LENGTH = 40;

const HAN_CHAR_RE = /\p{Script=Han}/u;
const KANA_OR_HANGUL_RE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const NON_MANDARIN_CHINESE_TAG_RE = /(?:^|-)(?:yue|nan|hak|wuu|latn)(?:-|$)/u;
const ALLOWED_CHINESE_PRIMARY_TAGS: ReadonlySet<string> = new Set(['zh', 'cmn', 'zho']);
const AUTO_SOURCE_TAGS: ReadonlySet<string> = new Set(['', 'auto', 'und', 'unknown', 'original']);

/** 判定选区文本是否应通过后台读音 Worker 查询带声调汉语拼音。 */
export function shouldRequestChinesePinyin(text: string, sourceLanguage = 'auto'): boolean {
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > MAX_CHINESE_PINYIN_TEXT_LENGTH) return false;
    if (!HAN_CHAR_RE.test(trimmed)) return false;
    if (KANA_OR_HANGUL_RE.test(trimmed)) return false;

    const normalizedTag = sourceLanguage.trim().toLowerCase().replace(/_/gu, '-');
    if (NON_MANDARIN_CHINESE_TAG_RE.test(normalizedTag)) return false;
    if (AUTO_SOURCE_TAGS.has(normalizedTag)) return true;

    const primary = normalizedTag.split('-')[0]!;
    return ALLOWED_CHINESE_PRIMARY_TAGS.has(primary);
}

/** 清理读音引擎返回的拼音空白与标点间距；若为空或与原文一致则返回 null。 */
export function formatChinesePinyinAnnotation(rawReading: unknown, sourceText: string): string | null {
    if (typeof rawReading !== 'string') return null;
    const normalized = rawReading
        .replace(/\s+([,.;!?，。！？、])/gu, '$1')
        .replace(/[\s\u3000]+/gu, ' ')
        .trim();
    if (!normalized || normalized === sourceText.trim()) return null;
    return normalized;
}
