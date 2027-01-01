/**
 * @file src/features/image-translation/background/imageTextTranslator.ts
 * 文件职责：封装图片 OCR 识别文本的语种识别、语境构造、有界分批与并发回退翻译流水线。
 * 主要内容：实现整图源语判定、邻近区域语境与篇章上下文组装、AI 多段切分与异常降级至有界并发工作池、原生批量翻译及严格原行位置回填。
 * 模块边界：通过注入的翻译与术语依赖执行文本翻译编排，不直接访问浏览器扩展存储、Offscreen 文档或后台消息路由。
 */
import {createImageTranslationFailure, imageTranslationFailureCode} from '../failure';
import {normalizeChineseLanguageCode} from '@/src/core/language/chinese';
import {isLanguageCodeMatch} from '@/src/core/language/codes';
import {identifyTextLanguage} from '@/src/core/language/identify';
import {FUNCTION_WORDS} from '@/src/core/language/lexicon';
import {classifyTranslationSkipReason} from '@/src/core/language/detect';
import {segmentScriptWords, type ScriptWord} from '@/src/core/language/scripts';
import {hasTranslatableText} from '@/src/core/translation/resultValidation';
import {buildGlossaryRevision, findGlossaryMatches, resolveGlossaryEntries, type GlossaryLibrary} from '@/src/core/glossary';
import {
    attachTranslationBatchFailedSlotObserver,
    attachTranslationRequestControl,
    attachTranslationGlossaryContext,
    getTranslationGlossaryContext,
    markTranslationRemainingBudget,
    allowUnchangedTranslationResult,
    markImageTextBatch,
} from '@/src/services/translation/requestSnapshot';
import {
    buildImageContextPrompt,
    buildImagePageMetadataBlock,
    createStableTermTracker,
    formatCarryOverGlossary,
    truncateAtomicPromptText,
    type ImagePromptPageContext,
    type TranslationTermPair,
} from '../translation/imagePrompting';
import {
    isNonTranslatableTechnicalLine,
    restoreCorruptedTechnicalTokens,
} from '../core/technicalTokens';
import {
    buildImageDiscourseContext,
    resolveImageTranslationUseCache,
} from '../translation/cacheKeys';
import {
    getErrorMessage,
    imageAbortError,
    parseRequiredString,
    type ImageOperationOptions,
} from './operationRegistry';

export const IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE = 'fluentReadImageTranslateTexts' as const;
export const IMAGE_TEXT_TRANSLATION_TIMEOUT_MS = 120_000;

export interface ImageTranslateTextsMessage {
    type: typeof IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE;
    texts?: unknown;
    /** 仅接收组合根验证过的 Offscreen 同栏标签位置。 */
    imageLabelSlots?: unknown;
    title?: unknown;
    pageContext?: unknown;
    forceRetranslate?: unknown;
    bypassTranslationCache?: unknown;
    requestId?: unknown;
    timeoutMs?: unknown;
    /** 仅在组合根附加的内部术语上下文存在时读取，普通 runtime 字段本身不构成信任。 */
    glossaryRevision?: unknown;
    sourceLanguage?: unknown;
    manga?: unknown;
    /** 显式启用单段容错：多段工作池模式下单段非超时/非取消错误保留原文并汇总 failedRegions，仅全部失败时抛错。 */
    allowPartialFailure?: unknown;
}

type ImageTextTranslationRequestBase = {
    context: string;
    pageContext: string;
    useCache: boolean;
    serviceOverride: string;
    requestTimeoutMs: number;
    sourceLanguageDetectionText?: string;
    glossaryRevision?: string;
    sourceLanguage?: string;
    targetLanguage?: string;
    modelOverride?: string;
    discourseContext?: string;
    enableAIContext?: true;
    aiMultiSegment?: true;
    mangaContext?: true;
};

export type ImageTextTranslationRequest = ImageTextTranslationRequestBase & (
    | {origin: string}
    | {origin: string[]}
);

export interface ImageTextTranslationDependencies {
    readonly getTranslationService: () => string;
    readonly getTranslationModel?: (service: string) => string | undefined;
    readonly supportsBatchTranslation: (service: string) => boolean;
    readonly supportsNativeBatch?: (service: string) => boolean;
    readonly supportsAIMultiSegment?: (service: string) => boolean;
    readonly isTextContextEnabled?: (service: string) => boolean;
    readonly getGlossaryConfig?: () => {glossaryEnabled: boolean; glossaryLibraries: GlossaryLibrary[]; from: string; to: string};
    readonly translateTexts: (request: ImageTextTranslationRequest) => Promise<string | string[]>;
    readonly now?: () => number;
}

/** 单段供应商保留同图相邻段落作为有界参考；不拼入待译正文，也不触发额外摘要请求。 */
function imageTextContext(texts: string[], index: number, title: string): string {
    const start = Math.max(0, index - 2);
    const nearby = texts.slice(start, index + 3)
        .filter((_value, offset) => start + offset !== index).map(value => value.slice(0, 480));
    if (!nearby.length) return title;
    return [title.slice(0, 320), 'Other text from the same image (reference only):', ...nearby].filter(Boolean).join('\n');
}

export function parseImagePromptPageContext(raw: unknown, title: string, isManga: boolean): ImagePromptPageContext {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {
            ...(title ? {title} : {}),
            manga: isManga,
            splitFragments: true,
        };
    }
    const record = raw as Record<string, unknown>;
    const resolvedTitle = typeof record.title === 'string' && record.title.trim() ? record.title : title;
    const alt = typeof record.alt === 'string'
        ? record.alt
        : (typeof record.imgAlt === 'string' ? record.imgAlt : undefined);
    const figcaption = typeof record.figcaption === 'string' ? record.figcaption : undefined;
    const surroundingContext = typeof record.surroundingContext === 'string' ? record.surroundingContext : undefined;
    return {
        ...(resolvedTitle ? {title: resolvedTitle} : {}),
        ...(alt ? {alt} : {}),
        ...(figcaption ? {figcaption} : {}),
        ...(surroundingContext ? {surroundingContext} : {}),
        manga: isManga,
        splitFragments: true,
    };
}

/** 使用 version 1 篇章协议构造邻段证据，确保 discourseCacheIdentity() 剥离易变邻段防止缓存雪崩。 */
function imageTextDiscourse(texts: string[], sourceIndex: number, manga = false): string {
    const neighbors = [];
    for (let index = Math.max(0, sourceIndex - 2); index <= Math.min(texts.length - 1, sourceIndex + 2); index++) {
        if (index !== sourceIndex) neighbors.push({region: index + 1, text: texts[index]!});
    }
    return buildImageDiscourseContext(sourceIndex + 1, neighbors, {manga});
}

const NUMBERED_UPPERCASE_LABEL_PATTERN = /^[A-Z]{4,40}(?:[ \t]{1,8}[A-Z]{4,40}){1,5}[ \t]{1,8}\d{1,4}$/u;
const NUMBERED_TITLE_LABEL_PATTERN = /^[A-Z][a-z]{2,19}[ \t]{1,4}\d{1,3}$/u;
const BARE_MEASUREMENT_UNIT_PATTERN = /^(?:mm|cm|km|um|nm|mg|kg|ml|ms|us|ns|px|pt|em|rem|dp|sp|hz|khz|mhz|ghz|db|kb|mb|gb|tb|fps|rpm)$/iu;
const WRAPPED_UNIT_TRANSLATION_PATTERN = /^[（(]([^()（）]+)[）)]$/u;
const SOURCE_CURRENCY_CUE_PATTERN = /[$€£¥₹₩¢]|(?:美元|美金|欧元|歐元|英镑|英鎊|日元|日圓|人民币|人民幣|ドル|달러|円|원)|(?:\b(?:usd|eur|gbp|jpy|cny|rmb|cad|aud|hkd|twd|dollar|dollars|euro|euros|pound|pounds|yen|yuan|cent|cents)\b)/iu;
const HALLUCINATED_CURRENCY_PATTERN = /(\d+(?:[.,]\d+)?)[ \t]*(?:美元|美金|US\$|\bUSD\b)/gu;
const PRINTING_CONTEXT_PATTERN = /\b(?:filament|filaments|nozzle|nozzles|slicing|slice|petg|abs|tpu|spool|extruder)\b/iu;
const PLA_MATERIAL_LABEL_PATTERN = /^PLA(?:[ \t]+PLA)*$/u;
const SENTENCE_END_PATTERN = /[.!?。！？؟۔…।॥]["'”’»）)\]】」』]*$/u;
const UI_DIALOG_CUE_PATTERN = /^(?:cancel|ok|auto|custom|customize|default|settings|apply|reset)$/iu;
const CHINESE_UI_FALSE_FRIENDS: ReadonlyMap<string, {
    readonly bad: ReadonlySet<string>;
    readonly zhHans: string;
    readonly zhHant: string;
    readonly requireDialog?: boolean;
    readonly requireCancel?: boolean;
}> = new Map([
    ['auto', {bad: new Set(['汽车', '汽車']), zhHans: '自动', zhHant: '自動', requireDialog: true}],
    ['custom', {bad: new Set(['风俗', '風俗', '海关', '海關']), zhHans: '自定义', zhHant: '自訂', requireDialog: true}],
    ['ok', {bad: new Set(['好的', '好']), zhHans: '确定', zhHant: '確定', requireDialog: true, requireCancel: true}],
    ['left nozzle', {bad: new Set(['离开喷嘴', '離開噴嘴']), zhHans: '左侧喷嘴', zhHant: '左側噴嘴'}],
    ['right nozzle', {bad: new Set(['正确的喷嘴', '正確的噴嘴']), zhHans: '右侧喷嘴', zhHant: '右側噴嘴'}],
]);
const MANGA_CJK_CHAR_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const MANGA_UNSPACED_CHAR_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}、。，．・；：！？…ー「」『』（）【】《》“”‘’〜～]/u;
const MANGA_UNSPACED_END_PATTERN = new RegExp(`${MANGA_UNSPACED_CHAR_PATTERN.source}$`, 'u');
const MANGA_UNSPACED_START_PATTERN = new RegExp(`^${MANGA_UNSPACED_CHAR_PATTERN.source}`, 'u');
const MANGA_NON_SOFT_BREAK_LINE_PATTERN = /^(?:[-*+•·▪◦‣][ \t]+|[•·▪◦‣※・]|(?:\(\d{1,3}\)|\d{1,3}[.)）]|[①-⑳]|（\d{1,2}）)[ \t]*|`{3,}|~{3,}|[-=*_─━═]{2,}|\||\/\/|\/\*|\*\/|[#$][ \t]+)|\s*[|]\s*$/u;

/** 仅用于漫画本地模型路径：合并气泡内软换行（CJK 无空格拼接，拉丁边界补空格），保留空行分段与列表/代码/分隔行。 */
export function normalizeMangaLocalSoftBreaks(text: string): string {
    if (!/[\r\n]/u.test(text)) return text;
    const lines = text.split(/\r?\n/u);
    const out: string[] = [];
    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) {
            out.push(rawLine);
            continue;
        }
        const prevIndex = out.length - 1;
        const prevRaw = prevIndex >= 0 ? out[prevIndex]! : '';
        const prevTrimmed = prevRaw.trim();
        if (prevTrimmed
            && !MANGA_NON_SOFT_BREAK_LINE_PATTERN.test(prevTrimmed)
            && !MANGA_NON_SOFT_BREAK_LINE_PATTERN.test(trimmed)
            && (MANGA_CJK_CHAR_PATTERN.test(prevTrimmed) || MANGA_CJK_CHAR_PATTERN.test(trimmed))) {
            const left = prevRaw.trimEnd();
            const needsSpace = !MANGA_UNSPACED_END_PATTERN.test(left) || !MANGA_UNSPACED_START_PATTERN.test(trimmed);
            out[prevIndex] = needsSpace ? `${left} ${trimmed}` : `${left}${trimmed}`;
        } else {
            out.push(rawLine);
        }
    }
    return out.join('\n');
}

const IMAGE_PAGE_CONTEXT_PREFIX = 'Page title: ';
const IMAGE_PAGE_CONTEXT_LIMIT = 240;
const AI_MULTI_SEGMENT_MAX_REGIONS = 24;
const AI_MULTI_SEGMENT_MAX_CHARS = 3500;
const NATIVE_BATCH_RECOVERY_CHUNK_SIZE = 8;
const GOOGLE_COMPACT_PRE_THRESHOLD = 32;
const AI_UI_DIALOG_MIN_REGIONS = 3;
const AI_UI_DIALOG_MAX_MEDIAN_LENGTH = 32;
const ARTICLE_PROSE_MIN_REGIONS = 3;
const ARTICLE_PROSE_MIN_REGION_LENGTH = 40;
const ARTICLE_PROSE_MIN_AVG_LENGTH = 55;
const ARTICLE_PROSE_MIN_TOTAL_CHARS = 180;
const REGION_RETRY_DELAY_MS = 350;
const REGION_RETRY_MIN_REMAINING_MS = 500;
const FATAL_IMAGE_BATCH_STATUS_CODES = new Set([401, 402, 403, 404]);
const AI_MULTI_SEGMENT_FALLBACK_CODES = new Set([
    'AI_MULTI_SEGMENT_RESPONSE_INVALID',
    'AI_MULTI_SEGMENT_REPAIR_FAILED',
    'TRANSLATION_SLOT_RESPONSE_INVALID',
]);

interface ImageUiNormalizationContext {
    readonly chineseTarget?: 'zh-Hans' | 'zh-Hant';
    readonly hasUiDialog: boolean;
    readonly hasCancelControl: boolean;
    readonly glossarySources: ReadonlySet<string>;
}

/** 仅在明确无歧义时清理图片界面译文里的幻觉货币后缀、孤立单位括号以及弹窗控件误译，不覆盖用户术语。 */
function normalizeImageUiTranslation(
    source: string,
    translated: string,
    uiContext: ImageUiNormalizationContext,
): string {
    const trimmedSource = source.trim();
    let normalized = translated;
    if (BARE_MEASUREMENT_UNIT_PATTERN.test(trimmedSource)) {
        const wrapped = normalized.trim().match(WRAPPED_UNIT_TRANSLATION_PATTERN);
        const unwrapped = wrapped?.[1]?.trim();
        if (unwrapped) normalized = unwrapped;
    }
    if (!SOURCE_CURRENCY_CUE_PATTERN.test(source)) {
        normalized = normalized.replace(HALLUCINATED_CURRENCY_PATTERN, (match, amount: string) => (
            source.includes(amount) ? amount : match
        ));
    }
    if (uiContext.chineseTarget && !uiContext.glossarySources.has(source)) {
        const rule = CHINESE_UI_FALSE_FRIENDS.get(trimmedSource.toLowerCase());
        if (rule
            && (!rule.requireDialog || uiContext.hasUiDialog)
            && (!rule.requireCancel || uiContext.hasCancelControl)
            && rule.bad.has(normalized.trim())) {
            normalized = uiContext.chineseTarget === 'zh-Hant' ? rule.zhHant : rule.zhHans;
        }
    }
    return normalized;
}

/** 识别包含多段较长正文的文章/帖子截图，供提示词追加篇章术语与相对时间一致性约束。 */
function isArticleProseBatch(texts: readonly string[], isManga: boolean): boolean {
    if (isManga) return false;
    let count = 0;
    let totalChars = 0;
    for (const raw of texts) {
        const trimmed = raw.trim();
        if (trimmed.length < ARTICLE_PROSE_MIN_REGION_LENGTH || isNonTranslatableTechnicalLine(trimmed)) continue;
        count += 1;
        totalChars += trimmed.length;
    }
    return count >= ARTICLE_PROSE_MIN_REGIONS
        && totalChars >= ARTICLE_PROSE_MIN_TOTAL_CHARS
        && totalChars / count >= ARTICLE_PROSE_MIN_AVG_LENGTH;
}

/** 识别短控件密集的界面弹窗，为启用 AI 上下文的整图多段调用附带有界术语一致性参考。 */
function imageUiDialogDiscourse(texts: readonly string[], isManga: boolean): string {
    if (isManga || texts.length < AI_UI_DIALOG_MIN_REGIONS) return '';
    const lengths = texts.map(text => text.trim().length).sort((a, b) => a - b);
    const mid = Math.floor(lengths.length / 2);
    const median = lengths.length % 2 === 1
        ? lengths[mid]!
        : (lengths[mid - 1]! + lengths[mid]!) / 2;
    if (median > AI_UI_DIALOG_MAX_MEDIAN_LENGTH) return '';
    return JSON.stringify({
        source: 'same image UI dialog',
        regionCount: texts.length,
        consistency: 'Keep domain terminology and concise UI control wording consistent across all segments in this dialog.',
    });
}

/** 两至六个较长全大写词和独立编号，或首字母大写常用标签加独立序号整数也可能是界面/文档说明；语法不能证明它是型号。
 * 保留短缩写、连写/带连接符或小数版本的原过滤，仅放行这一有界歧义；不猜词义或改写源文字。
 */
function hasImageTranslationText(text: string): boolean {
    const trimmed = text.trim();
    return hasTranslatableText(text)
        || NUMBERED_UPPERCASE_LABEL_PATTERN.test(trimmed)
        || NUMBERED_TITLE_LABEL_PATTERN.test(trimmed);
}

/** 构造严格不超过 broker 直接透传上限（240 字符）的页面标题语境，不触发额外页面摘要请求。 */
function formatImagePageContext(title: string): string {
    const normalized = title.replace(/[\r\n\t]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim();
    if (!normalized) return '';
    let value = IMAGE_PAGE_CONTEXT_PREFIX;
    for (const character of normalized) {
        if (value.length + character.length > IMAGE_PAGE_CONTEXT_LIMIT) break;
        value += character;
    }
    return value;
}

/** 构造严格不超过 240 字符的结构化图片元数据（alt / figcaption / title），避免触发额外页面摘要调用。 */
function formatBoundedImagePageMetadata(pageContext: ImagePromptPageContext, fallbackTitle: string): string {
    if (!pageContext.alt && !pageContext.figcaption && !pageContext.surroundingContext) {
        return formatImagePageContext(pageContext.title ?? fallbackTitle);
    }
    const block = buildImagePageMetadataBlock(pageContext);
    let value = '';
    for (const character of block) {
        if (value.length + character.length > IMAGE_PAGE_CONTEXT_LIMIT) break;
        value += character;
    }
    return value.trimEnd();
}

/** 将有序图片区域切分为有界的 AI 多段批次，使常见对话框在单次连贯调用中完成。 */
function chunkImageMultiSegmentRegions(texts: readonly string[]): Array<{start: number; texts: string[]}> {
    const chunks: Array<{start: number; texts: string[]}> = [];
    let current: {start: number; texts: string[]; chars: number} | undefined;
    for (let index = 0; index < texts.length; index++) {
        const text = texts[index]!;
        if (!current || current.texts.length >= AI_MULTI_SEGMENT_MAX_REGIONS
            || current.chars + text.length > AI_MULTI_SEGMENT_MAX_CHARS) {
            current = {start: index, texts: [], chars: 0};
            chunks.push(current);
        }
        current.texts.push(text);
        current.chars += text.length;
    }
    return chunks;
}

function isAIMultiSegmentFallbackError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const candidate = error as {name?: unknown; code?: unknown};
    return candidate.name === 'AIMultiSegmentResponseError'
        || (typeof candidate.code === 'string' && AI_MULTI_SEGMENT_FALLBACK_CODES.has(candidate.code));
}

function isAbortOrBudgetError(error: unknown, signal: AbortSignal): boolean {
    return signal.aborted
        || (error as {name?: unknown} | null)?.name === 'AbortError'
        || getErrorMessage(error) === '图片文字翻译总时间已耗尽';
}

function isFatalImageBatchError(error: unknown): boolean {
    if (imageTranslationFailureCode(error)) return true;
    const record = error as {statusCode?: unknown; status?: unknown} | null;
    const status = typeof record?.statusCode === 'number' ? record.statusCode : record?.status;
    return typeof status === 'number' && FATAL_IMAGE_BATCH_STATUS_CODES.has(status);
}

function isNonRetryableRegionError(error: unknown): boolean {
    return isFatalImageBatchError(error) || (error as {retryable?: unknown} | null)?.retryable === false;
}

function waitForRegionRetry(delayMs: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(imageAbortError(false));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, delayMs);
        signal.addEventListener('abort', onAbort, {once: true});
    });
}

const NON_ENGLISH_LATIN_LEXICONS = Object.entries(FUNCTION_WORDS.Latin)
    .filter(([language]) => language !== 'en')
    .map(([, lexicon]) => lexicon);

function isCompatibleImageWritingFamily(words: readonly ScriptWord[]): boolean {
    const scripts = new Set(words.map(word => word.script));
    if (scripts.size === 1) return true;
    return scripts.size === 2 && scripts.has('Han') && (scripts.has('Kana') || scripts.has('Hangul'));
}

function isConservativeEnglishUiFallback(words: readonly ScriptWord[]): boolean {
    if (words.length < 4 || words.some(word => /[^A-Za-z']/u.test(word.text))) return false;
    const asciiLetters = words.reduce((sum, word) => sum + word.letters, 0);
    if (asciiLetters < 20) return false;
    const lowered = new Set(words.map(word => word.text.toLowerCase()));
    let enHits = 0;
    for (const word of lowered) {
        if (FUNCTION_WORDS.Latin.en.has(word)) enHits += 1;
    }
    return !NON_ENGLISH_LATIN_LEXICONS.some(lexicon => {
        let nonEnHits = 0;
        for (const word of lowered) {
            if (!FUNCTION_WORDS.Latin.en.has(word) && lexicon.has(word)) nonEnHits += 1;
        }
        return nonEnHits > enHits;
    });
}

/** 识别兼容书写体系的整图源语；auto 模式下为所有服务固定可靠源语（含纯 ASCII 英文界面短语兜底），防止孤立短词被误判。 */
function detectImageSourceLanguage(
    imageDetectionText: string,
    configuredSourceLanguage: string | undefined,
    targetLanguage: string | undefined,
    identify: (text: string) => ReturnType<typeof identifyTextLanguage>,
): {identified: boolean; pinned?: string} {
    const words = segmentScriptWords(imageDetectionText)
        .filter(word => !(word.script === 'Greek' && word.text.length === 1));
    if (!isCompatibleImageWritingFamily(words)) return {identified: false};
    const imageLanguage = identify(imageDetectionText);
    const identified = imageLanguage.status === 'identified';
    if (configuredSourceLanguage !== 'auto') return {identified};
    const normalizedTarget = targetLanguage ? normalizeChineseLanguageCode(targetLanguage) : undefined;
    if (identified) {
        const pinned = !normalizedTarget || !imageLanguage.languages.includes(normalizedTarget)
            ? imageLanguage.languages[0] : undefined;
        return {identified: true, pinned};
    }
    const pinned = imageLanguage.status === 'unknown'
        && imageLanguage.bestGuess === 'en'
        && normalizedTarget !== 'en'
        && isConservativeEnglishUiFallback(words)
        ? 'en' : undefined;
    return {identified: false, pinned};
}

export type ImageTranslationUnchangedReason = 'same-target-language';

export interface ImageTextTranslationRegionFailure {
    index: number;
    error: string;
}

function isConservativeEnglishProseFallback(
    meaningfulTexts: readonly string[],
    allWords: readonly ScriptWord[],
    combinedId: ReturnType<typeof identifyTextLanguage>,
    targetLanguage: string,
): boolean {
    if (!isLanguageCodeMatch('en', targetLanguage)) return false;
    if (combinedId.status !== 'unknown' || combinedId.bestGuess !== 'en') return false;
    if (!isConservativeEnglishUiFallback(allWords)) return false;
    // 仅当图中包含完整英文散文句（至少 5 个纯 ASCII 词且含小写词，非短界面表头枚举）时，
    // 才在无功能词的统计兜底分支判定整图为英文，避免误拦短表头或非英文拉丁短语。
    return meaningfulTexts.some(text => {
        const lineWords = segmentScriptWords(text);
        return lineWords.length >= 5
            && lineWords.every(word => word.script === 'Latin' && /^[A-Za-z']+$/u.test(word.text))
            && lineWords.some(word => /^[a-z]/u.test(word.text));
    });
}

/**
 * 整图合并 OCR 文本与目标语言一致且剩余未跳过行不含明显异语种脚本/反证时，
 * 判定整图无需翻译，防止短英文横幅等被误送入翻译服务做同语种改写并擦除重绘原图。
 */
function isWholeImageSameTargetLanguage(
    meaningfulTexts: readonly string[],
    remainingTexts: readonly string[],
    targetLanguage: string,
    identify: (text: string) => ReturnType<typeof identifyTextLanguage>,
): boolean {
    const combined = meaningfulTexts.join(' ');
    const allWords = segmentScriptWords(combined)
        .filter(word => !(word.script === 'Greek' && word.text.length === 1));
    if (!isCompatibleImageWritingFamily(allWords)) return false;
    const sameTargetDirectly = classifyTranslationSkipReason(combined, targetLanguage) === 'same-target';
    if (!sameTargetDirectly && !isConservativeEnglishProseFallback(meaningfulTexts, allWords, identify(combined), targetLanguage)) {
        return false;
    }
    for (const line of remainingTexts) {
        const identification = identify(line);
        if (identification.status === 'identified'
            && !identification.languages.some(detected => isLanguageCodeMatch(detected, targetLanguage))) {
            return false;
        }
    }
    return true;
}

export async function translateImageTexts(
    texts: string[],
    title: string,
    dependencies: ImageTextTranslationDependencies,
    options: ImageOperationOptions,
    message: ImageTranslateTextsMessage,
): Promise<{
    translations: string[];
    targetLanguage?: string;
    failedRegions?: ImageTextTranslationRegionFailure[];
    unchangedReason?: ImageTranslationUnchangedReason;
}> {
    if (options.signal.aborted) throw imageAbortError(false);
    const glossaryContext = getTranslationGlossaryContext(message);
    const isManga = Boolean(glossaryContext) && message.manga === true;
    const sourceLanguage = glossaryContext ? parseRequiredString(message.sourceLanguage, 'sourceLanguage') : undefined;
    const glossaryConfig = dependencies.getGlossaryConfig?.();
    const targetLanguage = glossaryConfig?.to;
    // 返回用于这次翻译的目标语言。排版阶段不再读取可能已被修改的设置。
    const language = targetLanguage ? {targetLanguage} : {};
    const glossaryRevision = glossaryContext ? parseRequiredString(message.glossaryRevision, 'glossaryRevision') : undefined;
    // OCR 事务冻结的词库版本仍须经过 broker 校验；期间关闭或删除词库不能被同目标早退吞掉。
    const glossaryChanged = glossaryRevision !== undefined && glossaryConfig !== undefined
        && glossaryRevision !== buildGlossaryRevision(glossaryConfig.glossaryLibraries, glossaryConfig.glossaryEnabled);
    const has3DPrintingContext = texts.some(text => PRINTING_CONTEXT_PATTERN.test(text));
    const explicitGlossarySources = new Set<string>();
    const nonTechnicalTexts = new Set<string>();
    for (let index = 0; index < texts.length; index++) {
        const text = texts[index]!;
        if (!isNonTranslatableTechnicalLine(text, index > 0 ? texts[index - 1] : undefined)) {
            nonTechnicalTexts.add(text);
        }
    }
    const meaningfulTexts: string[] = [];
    const uniqueTexts: string[] = [];
    const distinctTexts = [...new Set(texts)];
    const matchedGlossaryTerms = glossaryConfig?.glossaryEnabled && glossaryConfig.glossaryLibraries.length > 0
        ? resolveGlossaryEntries(glossaryConfig.glossaryLibraries, {
            text: distinctTexts,
            sourceLanguage: sourceLanguage ?? glossaryConfig.from,
            targetLanguage: glossaryConfig.to,
            pageUrl: glossaryContext?.pageUrl,
        }).terms
        : [];
    const languageIdCache = new Map<string, ReturnType<typeof identifyTextLanguage>>();
    const identifyCached = (value: string): ReturnType<typeof identifyTextLanguage> => {
        const cached = languageIdCache.get(value);
        if (cached) return cached;
        const identified = identifyTextLanguage(value);
        languageIdCache.set(value, identified);
        return identified;
    };
    let hasAnyExplicitGlossary = false;
    let sawSameTargetLine = false;
    for (const text of distinctTexts) {
        const hasExplicitGlossary = matchedGlossaryTerms.length > 0
            && findGlossaryMatches(text.normalize('NFC'), matchedGlossaryTerms).length > 0;
        if (hasExplicitGlossary) {
            hasAnyExplicitGlossary = true;
            explicitGlossarySources.add(text);
            uniqueTexts.push(text);
            continue;
        }
        if (has3DPrintingContext && PLA_MATERIAL_LABEL_PATTERN.test(text.trim())) continue;
        if (!hasImageTranslationText(text)) continue;
        if (!nonTechnicalTexts.has(text)) continue;
        meaningfulTexts.push(text);
        if (targetLanguage && !glossaryChanged && classifyTranslationSkipReason(text, targetLanguage) === 'same-target') {
            sawSameTargetLine = true;
            continue;
        }
        uniqueTexts.push(text);
    }
    // 不删 OCR 行，阅读面板与图片坐标仍以原行对齐；纯标识整图无需外发请求。
    if (uniqueTexts.length === 0) {
        return {
            translations: [...texts],
            ...language,
            ...(sawSameTargetLine ? {unchangedReason: 'same-target-language' as const} : {}),
        };
    }
    if (targetLanguage && !glossaryChanged && !hasAnyExplicitGlossary && meaningfulTexts.length > 0
        && isWholeImageSameTargetLanguage(meaningfulTexts, uniqueTexts, targetLanguage, identifyCached)) {
        return {
            translations: [...texts],
            ...language,
            unchangedReason: 'same-target-language' as const,
        };
    }
    const service = dependencies.getTranslationService();
    const modelOverride = dependencies.getTranslationModel?.(service)?.trim() || undefined;
    const useImageContext = dependencies.isTextContextEnabled?.(service) === true;
    const useAIMultiSegment = dependencies.supportsAIMultiSegment?.(service) === true;
    const useNativeBatch = dependencies.supportsNativeBatch
        ? dependencies.supportsNativeBatch(service)
        : dependencies.supportsBatchTranslation(service);
    const batchTranslation = !useAIMultiSegment && useNativeBatch && !useImageContext;
    const supportsImageLabelSlots = (service === 'google' || service === 'freeTranslation') && batchTranslation;
    const slots = message.imageLabelSlots;
    const candidates = supportsImageLabelSlots && Array.isArray(slots) && slots.length <= texts.length
        ? new Set(slots) : undefined;
    const orderedRegions = useAIMultiSegment || useImageContext || (service === 'google' && batchTranslation);
    const workerConcurrency = dependencies.supportsNativeBatch || dependencies.supportsAIMultiSegment
        ? 6
        : (isManga && useImageContext ? 4 : 3);
    const parsedPageContext = parseImagePromptPageContext(message.pageContext, title, isManga);
    const hasExtraPageMeta = Boolean(parsedPageContext.alt || parsedPageContext.figcaption || parsedPageContext.surroundingContext);
    const imagePageContext = useImageContext && (dependencies.supportsAIMultiSegment !== undefined || hasExtraPageMeta)
        ? formatBoundedImagePageMetadata(parsedPageContext, title)
        : '';
    const useCache = resolveImageTranslationUseCache({
        forceRetranslate: message.forceRetranslate === true,
        bypassTranslationCache: message.bypassTranslationCache === true,
    });
    const translatedSources = new Set(uniqueTexts);
    const allSourceIndexes = orderedRegions || Boolean(candidates?.size)
        ? texts.flatMap((text, index) => translatedSources.has(text) ? [index] : [])
        : [];
    const hasOnlyNonTranslatableBetween = (leftIndex: number, rightIndex: number): boolean => {
        for (let cursor = leftIndex + 1; cursor < rightIndex; cursor++) {
            if (hasImageTranslationText(texts[cursor]!)) return false;
        }
        return true;
    };
    const rawLabelSlotPositions = candidates && allSourceIndexes.flatMap((index, position) => {
        if (!candidates.has(index)) return [];
        const prevIndex = allSourceIndexes[position - 1];
        const nextIndex = allSourceIndexes[position + 1];
        const hasAdjacentPrev = prevIndex === index - 1;
        const hasAdjacentNext = nextIndex === index + 1;
        const hasGroupedPrev = prevIndex !== undefined && candidates.has(prevIndex) && hasOnlyNonTranslatableBetween(prevIndex, index);
        const hasGroupedNext = nextIndex !== undefined && candidates.has(nextIndex) && hasOnlyNonTranslatableBetween(index, nextIndex);
        return (hasAdjacentPrev && hasAdjacentNext) || hasGroupedPrev || hasGroupedNext
            ? [position] : [];
    });
    const sourceIndexes = orderedRegions ? allSourceIndexes : [];
    let sourceToRequestPos: number[] | undefined;
    let compactSourceIndexes: number[] | undefined;
    let requestTexts: string[];
    let imageLabelSlots: number[] | undefined;
    if (service === 'google' && batchTranslation && sourceIndexes.length > GOOGLE_COMPACT_PRE_THRESHOLD) {
        const rawLabelSet = new Set(rawLabelSlotPositions);
        const standaloneFirstPos = new Map<string, number>();
        const compactedIndexes: number[] = [];
        const compactLabelSlots: number[] = [];
        sourceToRequestPos = new Array<number>(sourceIndexes.length);
        // 密集截图（>32 段，会拆出多次 Google 批译请求）仅折叠无邻文语境的重复独立 <pre> 槽位，保留标签组与句间顺序并减少批次数。
        sourceIndexes.forEach((sourceIndex, pos) => {
            const text = texts[sourceIndex]!;
            const isLabelSlot = rawLabelSet.has(pos);
            const isStandalonePre = !isLabelSlot && !SENTENCE_END_PATTERN.test(text.trimEnd());
            const existingPos = isStandalonePre ? standaloneFirstPos.get(text) : undefined;
            if (existingPos !== undefined) {
                sourceToRequestPos![pos] = existingPos;
                return;
            }
            const compactPos = compactedIndexes.length;
            compactedIndexes.push(sourceIndex);
            sourceToRequestPos![pos] = compactPos;
            if (isLabelSlot) compactLabelSlots.push(compactPos);
            else if (isStandalonePre) standaloneFirstPos.set(text, compactPos);
        });
        compactSourceIndexes = compactedIndexes;
        requestTexts = compactedIndexes.map(index => texts[index]!);
        imageLabelSlots = candidates ? compactLabelSlots : undefined;
    } else if (orderedRegions) {
        requestTexts = sourceIndexes.map(index => texts[index]!);
        imageLabelSlots = rawLabelSlotPositions;
    } else {
        requestTexts = isManga && service === 'localTranslation'
            ? uniqueTexts.map(normalizeMangaLocalSoftBreaks)
            : uniqueTexts;
        if (rawLabelSlotPositions) {
            const uniqueIndexByText = new Map(uniqueTexts.map((text, index) => [text, index]));
            imageLabelSlots = [...new Set(rawLabelSlotPositions.map(pos => uniqueIndexByText.get(texts[allSourceIndexes[pos]!]!)!))]
                .sort((a, b) => a - b);
        }
    }
    const imageDetectionText = uniqueTexts.join('\n');
    // 只借用可靠、单一文字体系的同图上下文；混合语种不能把短外语词误判成目标语言而漏译。
    const imageSourceLanguage = detectImageSourceLanguage(
        imageDetectionText,
        sourceLanguage ?? glossaryConfig?.from,
        targetLanguage,
        identifyCached,
    );
    const useImageDetectionText = service === 'localTranslation' && imageSourceLanguage.identified;
    const effectiveSourceLanguage = imageSourceLanguage.pinned ?? sourceLanguage;
    const now = dependencies.now ?? (() => performance.now());
    const deadline = now() + Math.min(options.timeoutMs, IMAGE_TEXT_TRANSLATION_TIMEOUT_MS);
    const baseRequest = {
        context: title,
        pageContext: '',
        useCache,
        serviceOverride: service,
        ...(modelOverride ? {modelOverride} : {}),
        ...language,
        ...(effectiveSourceLanguage ? {sourceLanguage: effectiveSourceLanguage} : {}),
        ...(glossaryContext ? {glossaryRevision} : {}),
    };
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (options.signal.aborted) abort();
    options.signal.addEventListener('abort', abort, {once: true});
    const remainingBudget = () => {
        if (controller.signal.aborted) throw imageAbortError(false);
        const remaining = Math.floor(deadline - now());
        if (remaining <= 0) throw new Error('图片文字翻译总时间已耗尽');
        return remaining;
    };
    const controlledRequest = <T extends ImageTextTranslationRequest>(
        request: T,
        batchLabelSlots: readonly number[] | undefined = imageLabelSlots,
    ) => {
        if ((service === 'google' || service === 'freeTranslation') && Array.isArray(request.origin)) {
            markImageTextBatch(request, batchLabelSlots);
        }
        const controlled = attachTranslationRequestControl(allowUnchangedTranslationResult(markTranslationRemainingBudget(request)), {
            signal: controller.signal, ownershipKey: `image:${options.requestId}`,
        });
        return glossaryContext ? attachTranslationGlossaryContext(controlled, glossaryContext) : controlled;
    };
    const allowPartialFailure = message.allowPartialFailure === true;
    const partialFailures: ImageTextTranslationRegionFailure[] = [];
    const failedRequestIndexes = new Set<number>();
    const firstIndexByText = orderedRegions ? undefined : new Map<string, number>();
    if (firstIndexByText) {
        for (let index = 0; index < texts.length; index++) {
            const text = texts[index]!;
            if (!firstIndexByText.has(text)) firstIndexByText.set(text, index);
        }
    }
    const sourceIndexOf = (requestIndex: number) => (
        compactSourceIndexes ? compactSourceIndexes[requestIndex]!
            : orderedRegions ? sourceIndexes[requestIndex]!
            : firstIndexByText!.get(uniqueTexts[requestIndex]!)!
    );
    const recordFailureAtRequestIndex = (requestIndex: number, errorText: string) => {
        failedRequestIndexes.add(requestIndex);
        if (sourceToRequestPos) {
            sourceIndexes.forEach((sourceIndex, pos) => {
                if (sourceToRequestPos[pos] === requestIndex) partialFailures.push({index: sourceIndex, error: errorText});
            });
            return;
        }
        if (orderedRegions) {
            partialFailures.push({index: sourceIndexes[requestIndex]!, error: errorText});
            return;
        }
        const failedText = uniqueTexts[requestIndex]!;
        texts.forEach((text, sourceIndex) => {
            if (text === failedText) partialFailures.push({index: sourceIndex, error: errorText});
        });
    };
    const recordOriginalFallback = (indexes: readonly number[], target: string[], errorText: string) => {
        for (const index of indexes) {
            target[index] = orderedRegions ? requestTexts[index]! : uniqueTexts[index]!;
            recordFailureAtRequestIndex(index, errorText);
        }
    };
    const translateRegionsWithWorkers = async (
        regionIndexes: readonly number[],
        target: string[],
        withDiscourseContext: boolean,
        throwIfAllFailed = true,
    ): Promise<number> => {
        let cursor = 0;
        let failed = false;
        let succeededCount = 0;
        let firstIsolatedError: {sourceIndex: number; error: unknown} | undefined;
        const translateSingleRegion = async (index: number, sourceIndex: number): Promise<string> => {
            const translation = await dependencies.translateTexts(controlledRequest({
                ...baseRequest, origin: requestTexts[index], requestTimeoutMs: remainingBudget(),
                context: imageTextContext(texts, sourceIndex, title),
                ...(withDiscourseContext ? {
                    pageContext: imagePageContext,
                    enableAIContext: true as const,
                    discourseContext: imageTextDiscourse(texts, sourceIndex, isManga),
                    ...(isManga ? {mangaContext: true as const} : {}),
                } : {}),
                ...(useImageDetectionText && identifyCached(requestTexts[index]).status === 'unknown'
                    ? {sourceLanguageDetectionText: imageDetectionText} : {}),
            }));
            if (typeof translation !== 'string') throw new Error('provider 未返回字符串译文');
            if (!translation.trim()) throw new Error('provider 返回空白译文');
            return translation;
        };
        // 并发窗口受限于 workerConcurrency，实际供应商并发仍由共享 broker 限流；有语境的重复文本按位置处理。
        const worker = async () => {
            while (cursor < regionIndexes.length && !failed) {
                const index = regionIndexes[cursor++]!;
                const sourceIndex = sourceIndexOf(index);
                let attemptError: unknown;
                try {
                    target[index] = await translateSingleRegion(index, sourceIndex);
                    succeededCount++;
                    continue;
                } catch (error) {
                    attemptError = error;
                    const remaining = Math.floor(deadline - now());
                    if (!failed
                        && (allowPartialFailure || requestTexts.length === 1)
                        && !isAbortOrBudgetError(error, controller.signal)
                        && !isNonRetryableRegionError(error)
                        && remaining > REGION_RETRY_DELAY_MS + REGION_RETRY_MIN_REMAINING_MS) {
                        try {
                            await waitForRegionRetry(REGION_RETRY_DELAY_MS, controller.signal);
                            target[index] = await translateSingleRegion(index, sourceIndex);
                            succeededCount++;
                            continue;
                        } catch (retryError) {
                            attemptError = retryError;
                        }
                    }
                }
                const messageText = getErrorMessage(attemptError);
                if (allowPartialFailure && requestTexts.length > 1 && !isAbortOrBudgetError(attemptError, controller.signal)) {
                    recordOriginalFallback([index], target, messageText);
                    firstIsolatedError ??= {sourceIndex, error: attemptError};
                    continue;
                }
                if (controller.signal.aborted) throw imageAbortError(false);
                failed = true;
                controller.abort();
                throw createImageTranslationFailure(`图片第 ${sourceIndex + 1} 段文字翻译失败：${messageText}`, attemptError);
            }
        };
        await Promise.all(Array.from({length: Math.min(workerConcurrency, regionIndexes.length)}, worker));
        if (throwIfAllFailed && firstIsolatedError && succeededCount === 0) {
            throw createImageTranslationFailure(
                `图片第 ${firstIsolatedError.sourceIndex + 1} 段文字翻译失败：${getErrorMessage(firstIsolatedError.error)}`,
                firstIsolatedError.error,
            );
        }
        return succeededCount;
    };
    const recoverNativeBatch = async (initialError: unknown): Promise<string[]> => {
        const recovered = new Array<string>(requestTexts.length);
        const allIndexes = Array.from({length: requestTexts.length}, (_, index) => index);
        if (requestTexts.length <= NATIVE_BATCH_RECOVERY_CHUNK_SIZE) {
            const succeeded = await translateRegionsWithWorkers(allIndexes, recovered, false, false);
            if (succeeded === 0) {
                throw createImageTranslationFailure(`图片文字批量翻译失败：${getErrorMessage(initialError)}`, initialError);
            }
            return recovered;
        }
        const labelSet = imageLabelSlots ? new Set(imageLabelSlots) : undefined;
        let totalSucceeded = 0;
        for (let start = 0; start < requestTexts.length; start += NATIVE_BATCH_RECOVERY_CHUNK_SIZE) {
            const end = Math.min(requestTexts.length, start + NATIVE_BATCH_RECOVERY_CHUNK_SIZE);
            const subTexts = requestTexts.slice(start, end);
            const subIndexes = allIndexes.slice(start, end);
            const subLabelSlots = labelSet
                ? subIndexes.flatMap((index, offset) => labelSet.has(index) ? [offset] : [])
                : undefined;
            try {
                const subResult = await dependencies.translateTexts(controlledRequest({
                    ...baseRequest, origin: subTexts, requestTimeoutMs: remainingBudget(),
                }, subLabelSlots));
                if (!Array.isArray(subResult) || subResult.length !== subTexts.length
                    || !subResult.every(value => typeof value === 'string' && value.trim())) {
                    throw new Error('provider 未返回等长非空字符串数组');
                }
                subResult.forEach((value, offset) => {recovered[start + offset] = value;});
                totalSucceeded += subResult.length;
            } catch (subError) {
                if (controller.signal.aborted) throw imageAbortError(false);
                if (isAbortOrBudgetError(subError, controller.signal)) {
                    if (totalSucceeded === 0) {
                        throw createImageTranslationFailure(`图片文字批量翻译失败：${getErrorMessage(subError)}`, subError);
                    }
                    recordOriginalFallback(allIndexes.slice(start), recovered, getErrorMessage(subError));
                    break;
                }
                if (isFatalImageBatchError(subError)) {
                    if (totalSucceeded === 0) {
                        throw createImageTranslationFailure(`图片文字批量翻译失败：${getErrorMessage(subError)}`, subError);
                    }
                    recordOriginalFallback(allIndexes.slice(start), recovered, getErrorMessage(subError));
                    break;
                }
                const subSucceeded = await translateRegionsWithWorkers(subIndexes, recovered, false, false);
                totalSucceeded += subSucceeded;
                if (subSucceeded === 0 && totalSucceeded === 0) {
                    throw createImageTranslationFailure(`图片文字批量翻译失败：${getErrorMessage(initialError)}`, initialError);
                }
            }
        }
        return recovered;
    };
    try {
        let translations: string[];
        if (useAIMultiSegment) {
            translations = new Array<string>(requestTexts.length);
            const aiUiDiscourse = useImageContext ? imageUiDialogDiscourse(requestTexts, isManga) : '';
            const promptPageContext: ImagePromptPageContext = isArticleProseBatch(requestTexts, isManga)
                ? {...parsedPageContext, articleProse: true}
                : parsedPageContext;
            const baseImagePrompt = useImageContext
                ? buildImageContextPrompt({
                    mode: 'batch',
                    targetLanguage,
                    pageContext: promptPageContext,
                })
                : '';
            const termTracker = useImageContext ? createStableTermTracker() : undefined;
            let hasCompletedPairs = false;
            const recordCompletedChunkPairs = (chunk: {start: number; texts: string[]}) => {
                if (!termTracker) return;
                const chunkPairs: TranslationTermPair[] = [];
                for (let offset = 0; offset < chunk.texts.length; offset++) {
                    const requestIndex = chunk.start + offset;
                    if (failedRequestIndexes.has(requestIndex)) continue;
                    chunkPairs.push({source: chunk.texts[offset]!, target: translations[requestIndex]!});
                }
                termTracker.addPairs(chunkPairs);
                hasCompletedPairs = true;
            };
            const chunks = chunkImageMultiSegmentRegions(requestTexts);
            let totalSucceeded = 0;
            let firstChunkError: unknown;
            for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
                const chunk = chunks[chunkIdx]!;
                const carryOverTerms = termTracker && hasCompletedPairs
                    ? termTracker.getTerms()
                    : [];
                const carryOverBlock = carryOverTerms.length > 0 ? formatCarryOverGlossary(carryOverTerms) : '';
                const suffix = [aiUiDiscourse, carryOverBlock].filter(Boolean).join('\n\n');
                const promptBudget = Math.max(0, 2400 - (suffix ? suffix.length + 2 : 0));
                const chunkDiscourse = useImageContext
                    ? [aiUiDiscourse, truncateAtomicPromptText(baseImagePrompt, promptBudget), carryOverBlock].filter(Boolean).join('\n\n')
                    : '';
                try {
                    const result = await dependencies.translateTexts(controlledRequest({
                        ...baseRequest,
                        origin: chunk.texts,
                        pageContext: imagePageContext,
                        aiMultiSegment: true as const,
                        ...(useImageContext ? {
                            enableAIContext: true as const,
                            ...(isManga ? {mangaContext: true as const} : {}),
                            discourseContext: chunkDiscourse,
                        } : {}),
                        requestTimeoutMs: remainingBudget(),
                    }));
                    if (!Array.isArray(result) || result.length !== chunk.texts.length
                        || !result.every(value => typeof value === 'string' && value.trim())) {
                        throw Object.assign(new Error('provider 未返回等长非空字符串数组'), {code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID'});
                    }
                    result.forEach((value, offset) => {translations[chunk.start + offset] = value;});
                    recordCompletedChunkPairs(chunk);
                    totalSucceeded += result.length;
                } catch (error) {
                    const isAbortOrBudget = isAbortOrBudgetError(error, controller.signal);
                    if (!isAbortOrBudget && (isAIMultiSegmentFallbackError(error)
                        || (allowPartialFailure && requestTexts.length > 1 && !isFatalImageBatchError(error)))) {
                        const chunkIndexes = Array.from({length: chunk.texts.length}, (_, offset) => chunk.start + offset);
                        const chunkSucceeded = await translateRegionsWithWorkers(
                            chunkIndexes, translations, useImageContext, !allowPartialFailure,
                        );
                        if (chunkSucceeded > 0) recordCompletedChunkPairs(chunk);
                        totalSucceeded += chunkSucceeded;
                        if (chunkSucceeded === 0 && totalSucceeded === 0) {
                            firstChunkError = error;
                            break;
                        }
                        continue;
                    }
                    if (allowPartialFailure && totalSucceeded > 0 && !controller.signal.aborted) {
                        const remainingIndexes = Array.from(
                            {length: requestTexts.length - chunk.start},
                            (_, offset) => chunk.start + offset,
                        );
                        recordOriginalFallback(remainingIndexes, translations, getErrorMessage(error));
                        break;
                    }
                    throw createImageTranslationFailure(`图片文字批量翻译失败：${getErrorMessage(error)}`, error);
                }
            }
            if (firstChunkError) {
                throw createImageTranslationFailure(`图片文字批量翻译失败：${getErrorMessage(firstChunkError)}`, firstChunkError);
            }
        } else if (batchTranslation) {
            try {
                const batchRequest = controlledRequest({
                    ...baseRequest, origin: requestTexts, requestTimeoutMs: remainingBudget(),
                });
                const result = await dependencies.translateTexts(
                    service === 'freeTranslation'
                        ? attachTranslationBatchFailedSlotObserver(batchRequest, ({index, error}) => {
                            recordFailureAtRequestIndex(index, error);
                        })
                        : batchRequest,
                );
                if (!Array.isArray(result) || result.length !== requestTexts.length
                    || !result.every(value => typeof value === 'string' && value.trim())) {
                    throw new Error('provider 未返回等长非空字符串数组');
                }
                translations = result;
            } catch (error) {
                if (allowPartialFailure && requestTexts.length > 1 && service !== 'freeTranslation'
                    && !isAbortOrBudgetError(error, controller.signal) && !isFatalImageBatchError(error)) {
                    translations = await recoverNativeBatch(error);
                } else {
                    throw createImageTranslationFailure(`图片文字批量翻译失败：${getErrorMessage(error)}`, error);
                }
            }
        } else {
            translations = new Array<string>(requestTexts.length);
            const allIndexes = Array.from({length: requestTexts.length}, (_, index) => index);
            await translateRegionsWithWorkers(allIndexes, translations, useImageContext);
        }
        if (controller.signal.aborted) throw imageAbortError(false);
        const failureSummary = partialFailures.length ? {failedRegions: partialFailures} : {};
        const normalizedTarget = targetLanguage ? normalizeChineseLanguageCode(targetLanguage) : undefined;
        const chineseTarget = normalizedTarget === 'zh-Hans' || normalizedTarget === 'zh-Hant' ? normalizedTarget : undefined;
        const uiControlHits = texts.filter(text => UI_DIALOG_CUE_PATTERN.test(text.trim())).length;
        const uiContext: ImageUiNormalizationContext = {
            chineseTarget,
            hasUiDialog: Boolean(imageLabelSlots?.length) || uiControlHits >= 2,
            hasCancelControl: texts.some(text => text.trim().toLowerCase() === 'cancel'),
            glossarySources: explicitGlossarySources,
        };
        const finalizeTranslatedRegion = (source: string, translated: string): string => (
            restoreCorruptedTechnicalTokens(source, normalizeImageUiTranslation(source, translated, uiContext))
        );
        if (orderedRegions) {
            const result = [...texts];
            sourceIndexes.forEach((sourceIndex, index) => {
                const translatedIndex = sourceToRequestPos ? sourceToRequestPos[index]! : index;
                result[sourceIndex] = failedRequestIndexes.has(translatedIndex)
                    ? texts[sourceIndex]!
                    : finalizeTranslatedRegion(texts[sourceIndex]!, translations[translatedIndex]!);
            });
            return {translations: result, ...language, ...failureSummary};
        }
        const byText = new Map(uniqueTexts.map((text, index) => [
            text,
            failedRequestIndexes.has(index) ? text : finalizeTranslatedRegion(text, translations[index]!),
        ]));
        return {translations: texts.map(text => byText.get(text) ?? text), ...language, ...failureSummary};
    } finally {
        options.signal.removeEventListener('abort', abort);
    }
}
