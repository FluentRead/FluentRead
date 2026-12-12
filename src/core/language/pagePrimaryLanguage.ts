/**
 * @file src/core/language/pagePrimaryLanguage.ts
 *
 * 文件职责：为自动全文翻译提供页面级主语言抽样与排除门控，防止单语排除语言网站在开启全局自动翻译时仍被启动并翻译零星外语控件。
 * 主要内容：提供无布局重排的有界正文块抽样（samplePageTextBlocks）、高置信主语言投票（detectPagePrimaryLanguage，仅在中性汉字消歧或高置信边界将 html[lang] 作为弱辅助，绝不单独信任 html[lang]）及自动翻译门控（shouldSkipAutoTranslationForExcludedPageLanguage）。
 * 模块边界：本文件属于 core 领域层，仅读取传入只读 Document 与字符串数组；不访问配置存储、不调用 getComputedStyle/getBoundingClientRect，也不阻断用户手动触发翻译。
 */

import {isLanguageCodeMatch, normalizeDetectedLanguageCode} from './codes';
import {identifyTextLanguage} from './identify';

const SKIP_TAGS = new Set([
    'script', 'style', 'noscript', 'template', 'svg', 'math', 'code', 'pre', 'kbd', 'samp',
    'nav', 'header', 'footer', 'aside', 'form', 'select', 'option', 'textarea', 'input', 'button',
    'iframe', 'object', 'embed', 'canvas', 'audio', 'video',
]);

const CONTENT_BLOCK_TAGS = new Set([
    'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'dd', 'figcaption',
]);

const INLINE_HIDDEN_STYLE_PATTERN = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/iu;
const MAX_VISITED_ELEMENTS = 200;
const MAX_SAMPLES = 16;
const MAX_TOTAL_SAMPLE_CHARS = 3000;
const MIN_BLOCK_SAMPLE_CHARS = 8;
const MIN_DIRECT_TEXT_SAMPLE_CHARS = 12;
const MAX_SAMPLE_WEIGHT = 240;
const MIN_TOTAL_IDENTIFIED_WEIGHT = 30;
const SINGLE_BLOCK_CONFIDENT_WEIGHT = 60;
const PRIMARY_DOMINANCE_THRESHOLD = 0.75;
const TIE_BREAKER_DOMINANCE_THRESHOLD = 0.7;
const MAX_RUNNER_UP_SHARE = 0.2;
const MAX_TIE_BREAKER_RUNNER_UP_SHARE = 0.15;

function isSkippedElement(element: Element): boolean {
    if (SKIP_TAGS.has(element.localName.toLowerCase())) return true;
    if (element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') return true;
    if (element.hasAttribute('data-fluent-read-ui') || element.getAttribute('data-fr-translation-owned') === 'true') return true;
    const inlineStyle = element.getAttribute('style');
    return Boolean(inlineStyle && INLINE_HIDDEN_STYLE_PATTERN.test(inlineStyle));
}

function normalizeSample(value: string): string {
    return value.replace(/\s+/gu, ' ').trim();
}

function extractDirectText(element: Element): string {
    const parts: string[] = [];
    for (let child = element.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3 && child.nodeValue) parts.push(child.nodeValue);
    }
    return normalizeSample(parts.join(' '));
}

function resolveSamplingRoot(doc: Document): Element | null {
    const body = doc.body;
    if (!body) return null;
    const primary = body.querySelector('main, article, [role="main"]');
    if (primary && !isSkippedElement(primary) && normalizeSample(primary.textContent || '').length >= MIN_TOTAL_IDENTIFIED_WEIGHT) {
        return primary;
    }
    return body;
}

/** 无布局重排的有界页面正文抽样；不调用 getComputedStyle 或 getBoundingClientRect。 */
export function samplePageTextBlocks(doc: Document): string[] {
    const root = resolveSamplingRoot(doc);
    if (!root) return [];

    const samples: string[] = [];
    const seen = new Set<string>();
    let totalChars = 0;
    const pushSample = (text: string, minLength: number): boolean => {
        if (text.length < minLength || seen.has(text)) return false;
        seen.add(text);
        samples.push(text);
        totalChars += text.length;
        return samples.length >= MAX_SAMPLES || totalChars >= MAX_TOTAL_SAMPLE_CHARS;
    };

    const stack: Element[] = [root];
    let visited = 0;
    while (stack.length > 0 && visited < MAX_VISITED_ELEMENTS) {
        const current = stack.pop()!;
        visited += 1;
        if (isSkippedElement(current)) continue;
        const tag = current.localName.toLowerCase();
        if (CONTENT_BLOCK_TAGS.has(tag)) {
            const text = normalizeSample(current.textContent || '');
            if (pushSample(text, MIN_BLOCK_SAMPLE_CHARS)) break;
            continue;
        }
        const directText = extractDirectText(current);
        if (directText.length >= MIN_DIRECT_TEXT_SAMPLE_CHARS && pushSample(directText, MIN_DIRECT_TEXT_SAMPLE_CHARS)) break;
        const children = current.children;
        for (let index = children.length - 1; index >= 0; index -= 1) {
            stack.push(children[index]!);
        }
    }

    if (samples.length > 0 && samples.length < MAX_SAMPLES && totalChars < MAX_TOTAL_SAMPLE_CHARS && doc.title) {
        pushSample(normalizeSample(doc.title), MIN_BLOCK_SAMPLE_CHARS);
    }
    return samples;
}

/**
 * 依据抽样文本块高置信识别页面主语言。
 * documentLang 仅作弱辅助（用于中性汉字简繁消歧或 70%–75% 边界确认），绝不单独作为跳过依据。
 */
export function detectPagePrimaryLanguage(
    samples: readonly string[],
    documentLang?: string,
): string | undefined {
    const specificScores = new Map<string, number>();
    let neutralChineseWeight = 0;
    let totalIdentifiedWeight = 0;
    let identifiedBlocks = 0;
    let mixedWeight = 0;

    for (const raw of samples) {
        const text = normalizeSample(raw);
        if (!text) continue;
        const weight = Math.min(text.length, MAX_SAMPLE_WEIGHT);
        const identification = identifyTextLanguage(text);
        if (identification.status === 'identified') {
            identifiedBlocks += 1;
            totalIdentifiedWeight += weight;
            if (identification.languages.length === 1) {
                const lang = identification.languages[0]!;
                specificScores.set(lang, (specificScores.get(lang) ?? 0) + weight);
            } else {
                neutralChineseWeight += weight;
            }
        } else if (identification.status === 'mixed') {
            mixedWeight += weight;
        }
    }

    if (totalIdentifiedWeight < MIN_TOTAL_IDENTIFIED_WEIGHT ||
        (identifiedBlocks < 2 && totalIdentifiedWeight < SINGLE_BLOCK_CONFIDENT_WEIGHT)) {
        return undefined;
    }

    const normalizedDocLang = documentLang ? normalizeDetectedLanguageCode(documentLang) : '';
    if (neutralChineseWeight > 0) {
        const hans = specificScores.get('zh-Hans') ?? 0;
        const hant = specificScores.get('zh-Hant') ?? 0;
        if (hans > hant) {
            specificScores.set('zh-Hans', hans + neutralChineseWeight);
        } else if (hant > hans) {
            specificScores.set('zh-Hant', hant + neutralChineseWeight);
        } else if (normalizedDocLang === 'zh-Hans' || normalizedDocLang === 'zh-Hant') {
            specificScores.set(normalizedDocLang, (specificScores.get(normalizedDocLang) ?? 0) + neutralChineseWeight);
        }
    }

    let topLang: string | undefined;
    let topScore = 0;
    let runnerUpScore = 0;
    for (const [lang, score] of specificScores) {
        if (score > topScore) {
            runnerUpScore = topScore;
            topScore = score;
            topLang = lang;
        } else if (score > runnerUpScore) {
            runnerUpScore = score;
        }
    }
    if (!topLang) return undefined;

    const totalWeight = totalIdentifiedWeight + mixedWeight;
    const topShare = topScore / totalWeight;
    const runnerUpShare = runnerUpScore / totalWeight;
    if (topShare >= PRIMARY_DOMINANCE_THRESHOLD && runnerUpShare <= MAX_RUNNER_UP_SHARE) {
        return topLang;
    }
    if (normalizedDocLang &&
        topShare >= TIE_BREAKER_DOMINANCE_THRESHOLD &&
        runnerUpShare <= MAX_TIE_BREAKER_RUNNER_UP_SHARE &&
        isLanguageCodeMatch(topLang, normalizedDocLang)) {
        return topLang;
    }
    return undefined;
}

/** 仅用于自动翻译门控：当页面高置信主语言命中排除语言时跳过整页自动翻译。 */
export function shouldSkipAutoTranslationForExcludedPageLanguage(
    doc: Document | undefined,
    excludedLanguages: readonly string[] | undefined,
): boolean {
    if (!doc || !excludedLanguages?.length) return false;
    const primary = detectPagePrimaryLanguage(samplePageTextBlocks(doc), doc.documentElement?.lang);
    return primary !== undefined && excludedLanguages.some(excluded => isLanguageCodeMatch(primary, excluded));
}
