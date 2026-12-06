/**
 * @file src/core/writing-precheck/engine.ts
 * 文件职责：提供零延迟（<5ms）纯 TypeScript 本地写作预检引擎与可插拔后端抽象，用于英语拼写、重复词、冠词、标点及中英混排排版检查。
 * 主要内容：内置高频英语拼写纠错词表、相邻重复词检测、不定冠词 a/an 语音例外校验、标点间距与中英混排间距规则；定义 WritingPrecheckBackend 插件接口以平滑承接后续 Harper Slim WASM 与 Local Companion 原生 Rust 后端，并提供不可变替换应用、整句抽取与有界 AI 润色提示格式化工具。
 * 模块边界：纯核心算法与领域契约，零浏览器 DOM、网络、存储或 Vue 依赖，可独立在任意测试与工作线程运行。
 */

export type WritingPrecheckCategory =
    | 'spelling'
    | 'grammar'
    | 'repetition'
    | 'punctuation'
    | 'spacing';

export type WritingPrecheckSeverity = 'error' | 'style';

export interface WritingPrecheckSuggestion {
    readonly replacement: string;
    readonly label: string;
}

export interface WritingPrecheckIssue {
    readonly id: string;
    readonly start: number;
    readonly end: number;
    readonly matchedText: string;
    readonly category: WritingPrecheckCategory;
    readonly severity: WritingPrecheckSeverity;
    readonly ruleId: string;
    readonly message: string;
    readonly suggestions: readonly WritingPrecheckSuggestion[];
}

export interface WritingPrecheckOptions {
    readonly maxLength?: number;
    readonly ignoredWords?: readonly string[];
    readonly ignoredIssueIds?: readonly string[];
    readonly disabledRules?: readonly string[];
    readonly checkCjkSpacing?: boolean;
}

export interface WritingPrecheckResult {
    readonly issues: readonly WritingPrecheckIssue[];
    readonly backendId: string;
    readonly elapsedMs: number;
    readonly truncated: boolean;
}

export interface WritingPrecheckBackend {
    readonly id: string;
    readonly label: string;
    check(text: string, options: WritingPrecheckOptions): Promise<readonly WritingPrecheckIssue[]> | readonly WritingPrecheckIssue[];
}

export interface WritingPrecheckEngineOptions {
    readonly backend?: WritingPrecheckBackend;
    readonly fallbackBackend?: WritingPrecheckBackend;
    readonly now?: () => number;
}

export interface WritingPrecheckEngine {
    readonly getBackendId: () => string;
    setBackend(backend: WritingPrecheckBackend | null): void;
    check(text: string, options?: WritingPrecheckOptions): Promise<WritingPrecheckResult>;
}

export const WRITING_PRECHECK_MAX_LENGTH = 12_000;
export const WRITING_PRECHECK_MAX_HINTS = 10;
export const WRITING_PRECHECK_HINT_MAX_LENGTH = 120;

const COMMON_ENGLISH_TYPOS: Readonly<Record<string, string>> = {
    accomodate: 'accommodate',
    acheive: 'achieve',
    alot: 'a lot',
    arguement: 'argument',
    availabe: 'available',
    becuase: 'because',
    beleive: 'believe',
    calender: 'calendar',
    commitee: 'committee',
    compatable: 'compatible',
    concious: 'conscious',
    definately: 'definitely',
    diffrent: 'different',
    documnet: 'document',
    enviroment: 'environment',
    existance: 'existence',
    freind: 'friend',
    funtion: 'function',
    goverment: 'government',
    immediatly: 'immediately',
    independant: 'independent',
    knowlege: 'knowledge',
    langauge: 'language',
    maintenence: 'maintenance',
    managment: 'management',
    mesage: 'message',
    neccessary: 'necessary',
    noticable: 'noticeable',
    occured: 'occurred',
    occurence: 'occurrence',
    orginal: 'original',
    paramter: 'parameter',
    performace: 'performance',
    persistant: 'persistent',
    priviledge: 'privilege',
    proccess: 'process',
    reccomend: 'recommend',
    recieve: 'receive',
    recomend: 'recommend',
    refered: 'referred',
    relevent: 'relevant',
    respone: 'response',
    retreive: 'retrieve',
    seperate: 'separate',
    sucessful: 'successful',
    syncronize: 'synchronize',
    teh: 'the',
    thier: 'their',
    togehter: 'together',
    tommorow: 'tomorrow',
    tranlsate: 'translate',
    untill: 'until',
    usally: 'usually',
    wierd: 'weird',
    writting: 'writing',
};

const INTENTIONAL_DUPLICATES = new Set(['had', 'that']);
const SILENT_H_WORDS = /^(?:hour|honest|honor|honour|heir|herb)/iu;
const CONSONANT_SOUND_VOWEL_WORDS = /^(?:uni[a-z]+|use[a-z]*|user[a-z]*|euro[a-z]*|one|once|ubiquit[a-z]*|util[a-z]*)$/iu;
const VOWEL_START_PATTERN = /^[aeiou]/u;
const UPPERCASE_LETTER_PATTERN = /[A-Z]/u;
const SKIP_SPAN_PATTERN = /`[^`\n]+`|https?:\/\/[^\s]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
const COMMON_TYPO_PATTERN = new RegExp(`\\b(?:${Object.keys(COMMON_ENGLISH_TYPOS).join('|')})\\b`, 'giu');
const DUPLICATE_WORD_PATTERN = /\b([A-Za-z]+)[ \t]+(\1)\b/giu;
const INDEFINITE_ARTICLE_PATTERN = /\b(an?)[ \t]+([A-Za-z]{2,})\b/giu;
const SPACE_BEFORE_PUNCT_PATTERN = /([A-Za-z0-9])[ \t]+([,.;:!?])/gu;
const DOUBLE_SPACE_PATTERN = /(\S)([ \t]{2,})(\S)/gu;
const REPEATED_PUNCT_PATTERN = /([,;])\1+/gu;
const HAS_CJK_PATTERN = /[\u4e00-\u9fff]/u;
const CJK_LATIN_SPACING_PATTERN = /([\u4e00-\u9fff])([A-Za-z0-9]+)/gu;
const LATIN_CJK_SPACING_PATTERN = /([A-Za-z0-9]+)([\u4e00-\u9fff])/gu;
const SENTENCE_BREAK_PATTERN = /[.!?\n。！？]/u;
const SENTENCE_END_PUNCT_PATTERN = /[.!?。！？]/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/gu;

interface SpanRange {
    readonly start: number;
    readonly end: number;
}

function collectSkippedSpans(text: string): SpanRange[] {
    const spans: SpanRange[] = [];
    SKIP_SPAN_PATTERN.lastIndex = 0;
    let match = SKIP_SPAN_PATTERN.exec(text);
    while (match !== null) {
        spans.push({start: match.index, end: match.index + match[0].length});
        match = SKIP_SPAN_PATTERN.exec(text);
    }
    return spans;
}

/** 针对升序扫描构建 O(1) 均摊跳过区间游标，等价于全量线性重叠判定。 */
function createSkippedSpanChecker(skipped: readonly SpanRange[]): (start: number, end: number) => boolean {
    let cursor = 0;
    return (start: number, end: number): boolean => {
        while (cursor < skipped.length && skipped[cursor]!.end <= start) cursor++;
        return cursor < skipped.length && skipped[cursor]!.start < end;
    };
}

function matchCase(source: string, replacement: string): string {
    if (source === source.toUpperCase() && UPPERCASE_LETTER_PATTERN.test(source)) {
        return replacement.toUpperCase();
    }
    if (source[0] && source[0] === source[0].toUpperCase() && source[0] !== source[0].toLowerCase()) {
        return replacement[0]!.toUpperCase() + replacement.slice(1);
    }
    return replacement;
}

function issueId(ruleId: string, start: number, end: number, matchedText: string): string {
    return `${ruleId}:${start}:${end}:${matchedText.toLowerCase()}`;
}

function needsAnArticle(nextWord: string): boolean {
    const lower = nextWord.toLowerCase();
    if (SILENT_H_WORDS.test(lower)) return true;
    if (CONSONANT_SOUND_VOWEL_WORDS.test(lower)) return false;
    return VOWEL_START_PATTERN.test(lower);
}

/** 创建内置纯 TypeScript 确定性预检后端（无需 WASM，耗时 <5ms）。 */
export function createBuiltinWritingPrecheckBackend(): WritingPrecheckBackend {
    return {
        id: 'builtin-ts',
        label: 'Built-in Local Precheck',
        check(text: string, options: WritingPrecheckOptions): WritingPrecheckIssue[] {
            if (!text.trim()) return [];
            const skipped = collectSkippedSpans(text);
            const issues: WritingPrecheckIssue[] = [];

            // 1. 常见英语拼写错误（直接按词表正则匹配，避免逐词 toLowerCase + 对象查表）
            let isSkipped = createSkippedSpanChecker(skipped);
            COMMON_TYPO_PATTERN.lastIndex = 0;
            let match = COMMON_TYPO_PATTERN.exec(text);
            while (match !== null) {
                const word = match[0];
                const start = match.index;
                const end = start + word.length;
                if (!isSkipped(start, end)) {
                    const lower = word.toLowerCase();
                    const fixed = matchCase(word, COMMON_ENGLISH_TYPOS[lower]!);
                    issues.push({
                        id: issueId('spelling-common-typo', start, end, word),
                        start,
                        end,
                        matchedText: word,
                        category: 'spelling',
                        severity: 'error',
                        ruleId: 'spelling-common-typo',
                        message: `拼写可能有误：“${word}” 建议改为 “${fixed}”`,
                        suggestions: [{replacement: fixed, label: fixed}],
                    });
                }
                match = COMMON_TYPO_PATTERN.exec(text);
            }

            // 2. 相邻重复英文单词
            isSkipped = createSkippedSpanChecker(skipped);
            DUPLICATE_WORD_PATTERN.lastIndex = 0;
            match = DUPLICATE_WORD_PATTERN.exec(text);
            while (match !== null) {
                const full = match[0];
                const first = match[1]!;
                const start = match.index;
                const end = start + full.length;
                if (!isSkipped(start, end) && !INTENTIONAL_DUPLICATES.has(first.toLowerCase())) {
                    issues.push({
                        id: issueId('repetition-duplicate-word', start, end, full),
                        start,
                        end,
                        matchedText: full,
                        category: 'repetition',
                        severity: 'error',
                        ruleId: 'repetition-duplicate-word',
                        message: `检测到连续重复词 “${first}”`,
                        suggestions: [{replacement: first, label: first}],
                    });
                }
                match = DUPLICATE_WORD_PATTERN.exec(text);
            }

            // 3. 英语不定冠词 a / an 搭配
            isSkipped = createSkippedSpanChecker(skipped);
            INDEFINITE_ARTICLE_PATTERN.lastIndex = 0;
            match = INDEFINITE_ARTICLE_PATTERN.exec(text);
            while (match !== null) {
                const article = match[1]!;
                const nextWord = match[2]!;
                const start = match.index;
                const end = start + match[0].length;
                if (!isSkipped(start, end)) {
                    const expectAn = needsAnArticle(nextWord);
                    const actualAn = article.toLowerCase() === 'an';
                    if (expectAn !== actualAn) {
                        const fixedArticle = matchCase(article, expectAn ? 'an' : 'a');
                        const replacement = `${fixedArticle} ${nextWord}`;
                        issues.push({
                            id: issueId('grammar-indefinite-article', start, end, match[0]),
                            start,
                            end,
                            matchedText: match[0],
                            category: 'grammar',
                            severity: 'error',
                            ruleId: 'grammar-indefinite-article',
                            message: `不定冠词搭配建议改为 “${replacement}”`,
                            suggestions: [{replacement, label: replacement}],
                        });
                    }
                }
                match = INDEFINITE_ARTICLE_PATTERN.exec(text);
            }

            // 4. 标点与多余空格
            isSkipped = createSkippedSpanChecker(skipped);
            SPACE_BEFORE_PUNCT_PATTERN.lastIndex = 0;
            match = SPACE_BEFORE_PUNCT_PATTERN.exec(text);
            while (match !== null) {
                const start = match.index + 1;
                const end = match.index + match[0].length;
                if (!isSkipped(start, end)) {
                    const punct = match[2]!;
                    const matched = match[0].slice(1);
                    issues.push({
                        id: issueId('punctuation-space-before', start, end, matched),
                        start,
                        end,
                        matchedText: matched,
                        category: 'punctuation',
                        severity: 'error',
                        ruleId: 'punctuation-space-before',
                        message: `标点 “${punct}” 前存在多余空格`,
                        suggestions: [{replacement: punct, label: punct}],
                    });
                }
                match = SPACE_BEFORE_PUNCT_PATTERN.exec(text);
            }

            isSkipped = createSkippedSpanChecker(skipped);
            DOUBLE_SPACE_PATTERN.lastIndex = 0;
            match = DOUBLE_SPACE_PATTERN.exec(text);
            while (match !== null) {
                const start = match.index + 1;
                const end = start + match[2]!.length;
                if (!isSkipped(start, end)) {
                    issues.push({
                        id: issueId('punctuation-double-space', start, end, match[2]!),
                        start,
                        end,
                        matchedText: match[2]!,
                        category: 'punctuation',
                        severity: 'style',
                        ruleId: 'punctuation-double-space',
                        message: '检测到连续多个空格，建议合并为单个空格',
                        suggestions: [{replacement: ' ', label: '单空格'}],
                    });
                }
                match = DOUBLE_SPACE_PATTERN.exec(text);
            }

            isSkipped = createSkippedSpanChecker(skipped);
            REPEATED_PUNCT_PATTERN.lastIndex = 0;
            match = REPEATED_PUNCT_PATTERN.exec(text);
            while (match !== null) {
                const start = match.index;
                const end = start + match[0].length;
                if (!isSkipped(start, end)) {
                    const punct = match[1]!;
                    issues.push({
                        id: issueId('punctuation-repeated', start, end, match[0]),
                        start,
                        end,
                        matchedText: match[0],
                        category: 'punctuation',
                        severity: 'error',
                        ruleId: 'punctuation-repeated',
                        message: `存在重复标点 “${match[0]}”`,
                        suggestions: [{replacement: punct, label: punct}],
                    });
                }
                match = REPEATED_PUNCT_PATTERN.exec(text);
            }

            // 5. 中英混排排版间距（仅作为克制的 style 建议；纯英文文本跳过双遍扫描）
            if (options.checkCjkSpacing !== false && HAS_CJK_PATTERN.test(text)) {
                isSkipped = createSkippedSpanChecker(skipped);
                CJK_LATIN_SPACING_PATTERN.lastIndex = 0;
                match = CJK_LATIN_SPACING_PATTERN.exec(text);
                while (match !== null) {
                    const start = match.index;
                    const end = start + match[0].length;
                    if (!isSkipped(start, end)) {
                        const replacement = `${match[1]!} ${match[2]!}`;
                        issues.push({
                            id: issueId('spacing-cjk-latin', start, end, match[0]),
                            start,
                            end,
                            matchedText: match[0],
                            category: 'spacing',
                            severity: 'style',
                            ruleId: 'spacing-cjk-latin',
                            message: '中英文之间建议留一格半角空格以提升阅读清晰度',
                            suggestions: [{replacement, label: replacement}],
                        });
                    }
                    match = CJK_LATIN_SPACING_PATTERN.exec(text);
                }

                isSkipped = createSkippedSpanChecker(skipped);
                LATIN_CJK_SPACING_PATTERN.lastIndex = 0;
                match = LATIN_CJK_SPACING_PATTERN.exec(text);
                while (match !== null) {
                    const start = match.index;
                    const end = start + match[0].length;
                    if (!isSkipped(start, end)) {
                        const replacement = `${match[1]!} ${match[2]!}`;
                        issues.push({
                            id: issueId('spacing-cjk-latin', start, end, match[0]),
                            start,
                            end,
                            matchedText: match[0],
                            category: 'spacing',
                            severity: 'style',
                            ruleId: 'spacing-cjk-latin',
                            message: '英文与中文之间建议留一格半角空格以提升阅读清晰度',
                            suggestions: [{replacement, label: replacement}],
                        });
                    }
                    match = LATIN_CJK_SPACING_PATTERN.exec(text);
                }
            }

            return issues;
        },
    };
}

function filterAndSortIssues(
    rawIssues: readonly WritingPrecheckIssue[],
    options: WritingPrecheckOptions,
): WritingPrecheckIssue[] {
    const ignoredWords = new Set((options.ignoredWords ?? []).map(word => word.trim().toLowerCase()).filter(Boolean));
    const ignoredIds = new Set(options.ignoredIssueIds ?? []);
    const disabledRules = new Set(options.disabledRules ?? []);

    const filtered = rawIssues.filter(issue => {
        if (ignoredIds.has(issue.id)) return false;
        if (disabledRules.has(issue.ruleId)) return false;
        if (ignoredWords.has(issue.matchedText.trim().toLowerCase())) return false;
        return issue.end > issue.start && issue.start >= 0;
    });

    filtered.sort((left, right) => left.start - right.start || left.end - right.end || left.ruleId.localeCompare(right.ruleId));

    const deduped: WritingPrecheckIssue[] = [];
    const seen = new Set<string>();
    for (const issue of filtered) {
        if (seen.has(issue.id)) continue;
        seen.add(issue.id);
        deduped.push(issue);
    }
    return deduped;
}

/** 创建支持可插拔后端与自动兜底回退的本地写作预检引擎。 */
export function createWritingPrecheckEngine(options: WritingPrecheckEngineOptions = {}): WritingPrecheckEngine {
    const fallback = options.fallbackBackend ?? createBuiltinWritingPrecheckBackend();
    let primary: WritingPrecheckBackend | null = options.backend ?? null;
    const now = options.now ?? (() => Date.now());

    return {
        getBackendId: () => primary?.id ?? fallback.id,
        setBackend(backend: WritingPrecheckBackend | null) {
            primary = backend;
        },
        async check(text: string, checkOptions: WritingPrecheckOptions = {}): Promise<WritingPrecheckResult> {
            const startedAt = now();
            const maxLength = checkOptions.maxLength ?? WRITING_PRECHECK_MAX_LENGTH;
            const truncated = text.length > maxLength;
            const boundedText = truncated ? text.slice(0, maxLength) : text;
            const activeBackend = primary ?? fallback;
            let rawIssues: readonly WritingPrecheckIssue[];
            let backendId = activeBackend.id;

            try {
                rawIssues = await activeBackend.check(boundedText, checkOptions);
            } catch {
                if (activeBackend === fallback) {
                    return {issues: [], backendId: fallback.id, elapsedMs: Math.max(0, now() - startedAt), truncated};
                }
                backendId = fallback.id;
                rawIssues = await fallback.check(boundedText, checkOptions);
            }

            const issues = filterAndSortIssues(rawIssues, checkOptions);
            return {
                issues,
                backendId,
                elapsedMs: Math.max(0, now() - startedAt),
                truncated,
            };
        },
    };
}

/** 将某条预检建议以纯字符串偏移方式应用到文本中，避免直接篡改无关位置。 */
export function applyPrecheckFix(text: string, issue: Pick<WritingPrecheckIssue, 'start' | 'end'>, replacement: string): string {
    const safeStart = Math.max(0, Math.min(issue.start, text.length));
    const safeEnd = Math.max(safeStart, Math.min(issue.end, text.length));
    return `${text.slice(0, safeStart)}${replacement}${text.slice(safeEnd)}`;
}

/** 提取包含当前问题片段的完整句子，供一键升级「AI 深度润色整句」使用。 */
export function extractSentenceContext(text: string, start: number, end: number): string {
    if (!text) return '';
    const clampedStart = Math.max(0, Math.min(start, text.length));
    const clampedEnd = Math.max(clampedStart, Math.min(end, text.length));

    let left = clampedStart;
    while (left > 0 && !SENTENCE_BREAK_PATTERN.test(text[left - 1]!)) {
        left--;
    }
    let right = clampedEnd;
    while (right < text.length && !SENTENCE_BREAK_PATTERN.test(text[right]!)) {
        right++;
    }
    if (right < text.length && SENTENCE_END_PUNCT_PATTERN.test(text[right]!)) {
        right++;
    }
    return text.slice(left, right).trim();
}

/** 将本地预检结果压缩为有界字符串摘要数组，供 WritingRequest.precheckHints 安全透传给 AI 润色。 */
export function formatPrecheckHints(
    issues: readonly WritingPrecheckIssue[],
    limit = WRITING_PRECHECK_MAX_HINTS,
): string[] {
    const boundedLimit = Math.max(0, Math.min(limit, WRITING_PRECHECK_MAX_HINTS));
    const hints: string[] = [];
    for (const issue of issues) {
        if (hints.length >= boundedLimit) break;
        const primary = issue.suggestions[0]?.replacement;
        const raw = primary
            ? `[${issue.category}] "${issue.matchedText}" -> "${primary}" (${issue.message})`
            : `[${issue.category}] "${issue.matchedText}" (${issue.message})`;
        const sanitized = raw.replace(CONTROL_CHAR_PATTERN, ' ').trim().slice(0, WRITING_PRECHECK_HINT_MAX_LENGTH);
        if (sanitized) hints.push(sanitized);
    }
    return hints;
}
