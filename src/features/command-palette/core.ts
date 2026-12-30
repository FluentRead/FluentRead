/**
 * @file src/features/command-palette/core.ts
 * 文件职责：实现全局命令面板的纯领域模型、命令目录构造、内联子选择器（切换服务与目标语言）、多语与拼音模糊搜索评分、最近使用排序、分组投影及键盘导航状态转移。
 * 主要内容：支持中英文标题、描述、拼音别名与快捷键标签的多词模糊匹配，按命中精度与最近执行次序稳定排序，支持子模式 Esc/Backspace 返回与常用目标语言快速切换，并对外暴露零浏览器依赖的命令类型与纯计算函数，供内容脚本组件与单元测试直接消费。
 * 模块边界：本文件属于 command-palette 的纯算法层，不访问 DOM、Shadow DOM、browser API 或持久化存储；动作执行与界面渲染分别由 content/runtime.ts 与 ui/CommandPalette.vue 负责。
 */

export type CommandPaletteCategory = 'recent' | 'translate' | 'workspace' | 'toggle' | 'results';

export type CommandPaletteActionId =
    | 'toggle-full-page'
    | 'toggle-whole-page-replace'
    | 'open-google-web-translate'
    | 'switch-display-mode'
    | 'switch-service'
    | 'switch-target-language'
    | 'switch-video-subtitle-mode'
    | 'start-section-translation'
    | 'start-area-translation'
    | 'open-sidepanel'
    | 'open-translation-center'
    | 'open-glossary'
    | 'open-document-translation'
    | 'open-reader-mode'
    | 'open-learning-center'
    | 'open-settings'
    | 'clear-translation-cache'
    | 'open-writing-assistant'
    | 'toggle-site-always-translate'
    | 'toggle-site-disable'
    | 'toggle-floating-ball'
    | 'toggle-smart-highlight'
    | 'toggle-writing-assistant';

export interface CommandPaletteItem {
    readonly id: CommandPaletteActionId;
    readonly category: Exclude<CommandPaletteCategory, 'recent' | 'results'>;
    readonly title: string;
    readonly description: string;
    readonly keywords: readonly string[];
    readonly shortcut?: string;
    readonly badge?: string;
    readonly available?: boolean;
    readonly hasSubmenu?: boolean;
}

export interface CommandPaletteChoiceItem {
    readonly id: string;
    readonly title: string;
    readonly description?: string;
    readonly keywords: readonly string[];
    readonly badge?: string;
    readonly active?: boolean;
}

export interface CommandPaletteSubmenuSpec {
    readonly actionId: CommandPaletteActionId;
    readonly title: string;
    readonly placeholder: string;
    readonly choices: readonly CommandPaletteChoiceItem[];
}

export interface CommandPaletteGroup {
    readonly category: CommandPaletteCategory;
    readonly items: readonly CommandPaletteItem[];
}

export interface CommandPaletteProjection {
    readonly groups: readonly CommandPaletteGroup[];
    readonly flatItems: readonly CommandPaletteItem[];
}

export type CommandPaletteKeyAction =
    | {readonly type: 'move'; readonly nextIndex: number}
    | {readonly type: 'execute'; readonly index: number}
    | {readonly type: 'back'}
    | {readonly type: 'close'}
    | {readonly type: 'noop'};

export interface CommandPaletteKeyOptions {
    readonly inSubmenu?: boolean;
    readonly queryEmpty?: boolean;
}

export interface HighlightMatchSegment {
    readonly text: string;
    readonly matched: boolean;
}

export interface CommandCatalogContext {
    readonly translate: (key: string) => string;
    readonly fullPageActive: boolean;
    readonly wholePageReplaceActive?: boolean;
    readonly canWholePageReplace?: boolean;
    readonly canOpenGoogleWebTranslate?: boolean;
    readonly displayMode: number;
    readonly floatingBallEnabled: boolean;
    readonly smartHighlightEnabled: boolean;
    readonly writingAssistantEnabled: boolean;
    readonly currentServiceLabel?: string;
    readonly currentTargetLanguageLabel?: string;
    readonly canSwitchService?: boolean;
    readonly canSwitchTargetLanguage?: boolean;
    readonly siteAlwaysTranslateEnabled?: boolean;
    readonly siteDisabledEnabled?: boolean;
    readonly canToggleSiteRules?: boolean;
    readonly canClearTranslationCache?: boolean;
    readonly canOpenTranslationCenter?: boolean;
    readonly canOpenGlossary?: boolean;
    readonly canSectionTranslate?: boolean;
    readonly canAreaTranslate: boolean;
    readonly canOpenSidepanel: boolean;
    readonly canOpenDocument: boolean;
    /** 阅读器模式只在可提取正文的顶层网页上提供。 */
    readonly canOpenReaderMode?: boolean;
    readonly canSmartHighlight: boolean;
    readonly canSwitchVideoSubtitleMode?: boolean;
    readonly videoSubtitleModeLabel?: string;
    readonly canOpenWritingAssistant?: boolean;
    readonly shortcuts?: Partial<{
        readonly fullPage: string;
        readonly wholePageReplace: string;
        readonly section: string;
        readonly area: string;
        readonly smartHighlight: string;
        readonly videoSubtitleMode: string;
        readonly writingHotkey: string;
    }>;
}

export interface TargetLanguageChoiceInput {
    readonly value: string;
    readonly label: string;
}

export interface TargetLanguageChoicesOptions {
    readonly currentTarget: string;
    readonly uiLanguage: string;
    readonly currentBadge: string;
    readonly quickToggleBadge: string;
    readonly languages: readonly TargetLanguageChoiceInput[];
}

export const MAX_RECENT_COMMANDS = 4;

const COMPACT_SEARCH_PATTERN = /[\s+_-]+/gu;
const QUERY_TOKEN_SPLIT_PATTERN = /\s+/u;
const MAX_FIELD_NORMALIZE_CACHE = 512;

interface NormalizedFieldText {
    readonly lower: string;
    readonly compact: string;
}

const fieldNormalizeCache = new Map<string, NormalizedFieldText>();

/** 归一化搜索片段：忽略大小写、空白和快捷键加号分隔符，便于匹配中英文、拼音和按键标签。 */
function getNormalizedFieldText(value: string): NormalizedFieldText {
    const cached = fieldNormalizeCache.get(value);
    if (cached) {
        fieldNormalizeCache.delete(value);
        fieldNormalizeCache.set(value, cached);
        return cached;
    }
    const lower = value.trim().toLowerCase();
    const compact = lower.replace(COMPACT_SEARCH_PATTERN, '');
    const entry: NormalizedFieldText = {lower, compact};
    if (fieldNormalizeCache.size >= MAX_FIELD_NORMALIZE_CACHE) {
        fieldNormalizeCache.delete(fieldNormalizeCache.keys().next().value!);
    }
    fieldNormalizeCache.set(value, entry);
    return entry;
}

/** 顺序子序列模糊匹配：命中越紧凑分值越高，未全部按序命中返回 0。 */
function fuzzySubsequenceScore(needle: string, haystack: string): number {
    if (!needle || !haystack || needle.length > haystack.length) return 0;
    let cursor = 0;
    let consecutive = 0;
    let maxConsecutive = 0;
    for (let index = 0; index < haystack.length && cursor < needle.length; index += 1) {
        if (haystack.charCodeAt(index) === needle.charCodeAt(cursor)) {
            cursor += 1;
            consecutive += 1;
            if (consecutive > maxConsecutive) maxConsecutive = consecutive;
        } else {
            consecutive = 0;
        }
    }
    if (cursor < needle.length) return 0;
    return 15 + maxConsecutive * 4 - Math.min(10, Math.floor((haystack.length - needle.length) / 4));
}

function scoreSingleField(token: string, compactToken: string, rawField: string, weight: number): number {
    const {lower: field, compact: compactField} = getNormalizedFieldText(rawField);
    if (!field) return 0;
    if (field === token || compactField === compactToken) return weight + 60;
    if (field.startsWith(token) || compactField.startsWith(compactToken)) return weight + 35;
    if (field.includes(token) || compactField.includes(compactToken)) return weight + 15;
    const fuzzy = fuzzySubsequenceScore(compactToken, compactField);
    return fuzzy > 0 ? Math.max(1, fuzzy + Math.floor(weight / 4)) : 0;
}

interface ParsedQueryToken {
    readonly token: string;
    readonly compact: string;
}

function parseQueryTokens(query: string): ParsedQueryToken[] {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return [];
    const rawTokens = trimmed.split(QUERY_TOKEN_SPLIT_PATTERN);
    const parsed: ParsedQueryToken[] = [];
    for (let i = 0; i < rawTokens.length; i += 1) {
        const token = rawTokens[i]!;
        parsed.push({token, compact: token.replace(COMPACT_SEARCH_PATTERN, '')});
    }
    return parsed;
}

interface SearchableEntry {
    readonly id: string;
    readonly title: string;
    readonly description?: string;
    readonly keywords: readonly string[];
    readonly shortcut?: string;
}

function scoreEntryTokens(item: SearchableEntry, tokens: readonly ParsedQueryToken[]): number {
    if (tokens.length === 0) return 1;

    let total = 0;
    for (let t = 0; t < tokens.length; t += 1) {
        const {token, compact} = tokens[t]!;
        let best = scoreSingleField(token, compact, item.title, 40);
        if (best < 94) {
            for (let k = 0; k < item.keywords.length; k += 1) {
                const keywordScore = scoreSingleField(token, compact, item.keywords[k]!, 34);
                if (keywordScore > best) {
                    best = keywordScore;
                    if (best >= 94) break;
                }
            }
        }
        if (best < 80 && item.shortcut) {
            const shortcutScore = scoreSingleField(token, compact, item.shortcut, 20);
            if (shortcutScore > best) best = shortcutScore;
        }
        if (best < 76 && item.description) {
            const descScore = scoreSingleField(token, compact, item.description, 16);
            if (descScore > best) best = descScore;
        }
        if (best < 72) {
            const idScore = scoreSingleField(token, compact, item.id, 12);
            if (idScore > best) best = idScore;
        }
        if (best <= 0) return 0;
        total += best;
    }
    return total;
}

/**
 * 计算单条命令与查询词的综合匹配分；返回 0 表示不匹配。
 * 多词查询（空格分隔）采用 AND 语义，每个词须至少命中标题、描述、别名关键词或快捷键之一。
 */
export function scoreCommandMatch(item: CommandPaletteItem, query: string): number {
    return scoreEntryTokens(item, parseQueryTokens(query));
}

/**
 * 将标题文本按查询词切分为有序高亮片段（cmdk 风格）。
 * 支持多词大小写不敏感子串命中与顺序子序列模糊回退，合并重叠与相邻区间且不产生空片段。
 */
export function highlightMatchSegments(
    text: string,
    query: string,
): readonly HighlightMatchSegment[] {
    if (!text) return [];
    const tokens = parseQueryTokens(query);
    if (tokens.length === 0) return [{text, matched: false}];

    const lowerText = text.toLowerCase();
    const ranges: Array<[number, number]> = [];

    for (let t = 0; t < tokens.length; t += 1) {
        const token = tokens[t]!.token;
        let foundSubstring = false;
        let searchFrom = 0;
        while (searchFrom <= lowerText.length - token.length) {
            const matchIndex = lowerText.indexOf(token, searchFrom);
            if (matchIndex === -1) break;
            foundSubstring = true;
            ranges.push([matchIndex, matchIndex + token.length]);
            searchFrom = matchIndex + token.length;
        }
        if (!foundSubstring) {
            const fuzzyPositions: number[] = [];
            let cursor = 0;
            for (let i = 0; i < lowerText.length && cursor < token.length; i += 1) {
                if (lowerText.charCodeAt(i) === token.charCodeAt(cursor)) {
                    fuzzyPositions.push(i);
                    cursor += 1;
                }
            }
            if (cursor === token.length) {
                for (let p = 0; p < fuzzyPositions.length; p += 1) {
                    const pos = fuzzyPositions[p]!;
                    ranges.push([pos, pos + 1]);
                }
            }
        }
    }

    if (ranges.length === 0) return [{text, matched: false}];

    ranges.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
    const merged: Array<[number, number]> = [ranges[0]!];
    for (let i = 1; i < ranges.length; i += 1) {
        const current = merged[merged.length - 1]!;
        const [start, end] = ranges[i]!;
        if (start <= current[1]) {
            if (end > current[1]) current[1] = end;
        } else {
            merged.push([start, end]);
        }
    }

    const segments: HighlightMatchSegment[] = [];
    let offset = 0;
    for (let i = 0; i < merged.length; i += 1) {
        const [start, end] = merged[i]!;
        if (start > offset) {
            segments.push({text: text.slice(offset, start), matched: false});
        }
        segments.push({text: text.slice(start, end), matched: true});
        offset = end;
    }
    if (offset < text.length) {
        segments.push({text: text.slice(offset), matched: false});
    }
    return segments;
}

/** 按与主面板一致的多词模糊规则过滤子选择器选项；空查询时保持预设优先顺序。 */
export function filterPaletteChoices(
    choices: readonly CommandPaletteChoiceItem[],
    query: string,
): CommandPaletteChoiceItem[] {
    const tokens = parseQueryTokens(query);
    if (tokens.length === 0) return [...choices];
    const scoredEntries: Array<{item: CommandPaletteChoiceItem; score: number; originalIndex: number}> = [];
    for (let i = 0; i < choices.length; i += 1) {
        const item = choices[i]!;
        const score = scoreEntryTokens(item, tokens);
        if (score > 0) scoredEntries.push({item, score, originalIndex: i});
    }
    scoredEntries.sort((left, right) => right.score - left.score || left.originalIndex - right.originalIndex);
    return scoredEntries.map((entry) => entry.item);
}

/** 将最新执行的命令置顶并去重，同时保留有界长度。 */
export function recordRecentCommand(
    recentIds: readonly CommandPaletteActionId[],
    executedId: CommandPaletteActionId,
    limit: number = MAX_RECENT_COMMANDS,
): CommandPaletteActionId[] {
    const maxItems = Math.max(1, limit);
    return [executedId, ...recentIds.filter((id) => id !== executedId)].slice(0, maxItems);
}

const CATEGORY_ORDER: readonly Exclude<CommandPaletteCategory, 'recent' | 'results'>[] = [
    'translate',
    'workspace',
    'toggle',
];

/**
 * 根据查询词和最近使用记录投影分组结果和扁平可导航列表。
 * 空查询时将最近使用置于顶部并按功能类别分组；有查询词时按匹配得分降序展示。
 */
export function filterAndGroupCommands(
    commands: readonly CommandPaletteItem[],
    query: string,
    recentIds: readonly CommandPaletteActionId[] = [],
): CommandPaletteProjection {
    const availableCommands = commands.filter((item) => item.available !== false);
    const tokens = parseQueryTokens(query);

    if (tokens.length === 0) {
        const groups: CommandPaletteGroup[] = [];
        const byId = new Map<CommandPaletteActionId, CommandPaletteItem>();
        for (const item of availableCommands) byId.set(item.id, item);
        const recentItems: CommandPaletteItem[] = [];
        const placedInRecent = new Set<CommandPaletteActionId>();
        for (const id of recentIds) {
            const item = byId.get(id);
            if (item) {
                recentItems.push(item);
                placedInRecent.add(item.id);
            }
        }

        if (recentItems.length > 0) {
            groups.push({category: 'recent', items: recentItems});
        }
        const byCategory: Record<Exclude<CommandPaletteCategory, 'recent' | 'results'>, CommandPaletteItem[]> = {
            translate: [],
            workspace: [],
            toggle: [],
        };
        for (const item of availableCommands) {
            if (!placedInRecent.has(item.id)) byCategory[item.category].push(item);
        }
        for (const category of CATEGORY_ORDER) {
            const items = byCategory[category];
            if (items.length > 0) groups.push({category, items});
        }
        const flatItems: CommandPaletteItem[] = [];
        for (const group of groups) flatItems.push(...group.items);
        return {groups, flatItems};
    }

    const recentRank = new Map<CommandPaletteActionId, number>();
    for (let i = 0; i < recentIds.length; i += 1) recentRank.set(recentIds[i]!, i);
    const scoredEntries: Array<{item: CommandPaletteItem; score: number; recent: number; originalIndex: number}> = [];
    for (let i = 0; i < availableCommands.length; i += 1) {
        const item = availableCommands[i]!;
        const score = scoreEntryTokens(item, tokens);
        if (score > 0) {
            scoredEntries.push({
                item,
                score,
                recent: recentRank.get(item.id) ?? Number.MAX_SAFE_INTEGER,
                originalIndex: i,
            });
        }
    }
    scoredEntries.sort((left, right) =>
        right.score - left.score
        || left.recent - right.recent
        || left.originalIndex - right.originalIndex,
    );
    const scored = scoredEntries.map((entry) => entry.item);

    return {
        groups: scored.length > 0 ? [{category: 'results', items: scored}] : [],
        flatItems: scored,
    };
}

/** 键盘导航状态转移：支持上下循环、Home/End、Enter 执行、子模式 Backspace/Esc 返回与 Esc 关闭。 */
export function resolvePaletteKeyAction(
    key: string,
    activeIndex: number,
    itemCount: number,
    options?: CommandPaletteKeyOptions,
): CommandPaletteKeyAction {
    if (key === 'Escape') return options?.inSubmenu ? {type: 'back'} : {type: 'close'};
    if (key === 'Backspace' && options?.inSubmenu && options?.queryEmpty) return {type: 'back'};
    if (itemCount <= 0) return {type: 'noop'};
    if (key === 'ArrowDown') {
        const nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % itemCount;
        return {type: 'move', nextIndex};
    }
    if (key === 'ArrowUp') {
        const nextIndex = activeIndex < 0 ? itemCount - 1 : (activeIndex - 1 + itemCount) % itemCount;
        return {type: 'move', nextIndex};
    }
    if (key === 'Home') return {type: 'move', nextIndex: 0};
    if (key === 'End') return {type: 'move', nextIndex: itemCount - 1};
    if (key === 'Enter' && activeIndex >= 0 && activeIndex < itemCount) {
        return {type: 'execute', index: activeIndex};
    }
    return {type: 'noop'};
}

const UI_LANGUAGE_PRIMARY_TARGET: Readonly<Record<string, string>> = {
    'zh-CN': 'zh-Hans',
    'zh-TW': 'zh-Hant',
    'en-US': 'en',
    'ja-JP': 'ja',
    'ko-KR': 'ko',
    'fr-FR': 'fr',
    'ru-RU': 'ru',
    'es-ES': 'es',
};

const TARGET_LANGUAGE_SEARCH_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
    'zh-Hans': ['简体中文', '中文', '汉语', 'jianzhong', 'zhongwen', 'chinese', 'simplified'],
    'zh-Hant': ['繁體中文', '繁体中文', '正體中文', 'fanti', 'traditional', 'chinese'],
    en: ['英语', '英文', 'yingyu', 'yingwen', 'english'],
    ja: ['日语', '日文', 'riyu', 'riwen', 'japanese'],
    ko: ['韩语', '韩文', 'hanyu', 'hanwen', 'korean'],
    fr: ['法语', '法文', 'fayu', 'french'],
    ru: ['俄语', '俄文', 'eyu', 'russian'],
    es: ['西班牙语', '西语', 'xibanyayu', 'spanish'],
    de: ['德语', 'deyu', 'german'],
    pt: ['葡萄牙语', 'putaoyayu', 'portuguese'],
    it: ['意大利语', 'yidaliyu', 'italian'],
    ar: ['阿拉伯语', 'alaboyu', 'arabic'],
};

/** 将界面语言映射到对应的默认目标翻译语言码。 */
export function resolvePrimaryTargetLanguage(uiLanguage: string): string {
    return Object.hasOwn(UI_LANGUAGE_PRIMARY_TARGET, uiLanguage)
        ? UI_LANGUAGE_PRIMARY_TARGET[uiLanguage]!
        : 'zh-Hans';
}

/** 计算一键快速切换的目标语言：非英语界面在主语言与英语间互切，英语界面在英语与简体中文间互切。 */
export function resolveQuickToggleTargetLanguage(currentTarget: string, uiLanguage: string): string {
    const primary = resolvePrimaryTargetLanguage(uiLanguage);
    if (primary === 'en') return currentTarget === 'en' ? 'zh-Hans' : 'en';
    return currentTarget === primary ? 'en' : primary;
}

/** 构造目标语言子选择器选项：首位预置快速切换目标语言，其次展示当前语言与完整目录。 */
export function buildTargetLanguageChoices(options: TargetLanguageChoicesOptions): CommandPaletteChoiceItem[] {
    const quickToggleCode = resolveQuickToggleTargetLanguage(options.currentTarget, options.uiLanguage);
    const ordered: CommandPaletteChoiceItem[] = [];
    const rest: CommandPaletteChoiceItem[] = [];
    let quickItem: CommandPaletteChoiceItem | null = null;
    let currentItem: CommandPaletteChoiceItem | null = null;

    for (const lang of options.languages) {
        const isCurrent = lang.value === options.currentTarget;
        const isQuick = lang.value === quickToggleCode && !isCurrent;
        const extraKeywords = Object.hasOwn(TARGET_LANGUAGE_SEARCH_KEYWORDS, lang.value)
            ? TARGET_LANGUAGE_SEARCH_KEYWORDS[lang.value]!
            : [];
        const item: CommandPaletteChoiceItem = {
            id: lang.value,
            title: lang.label,
            keywords: [lang.value, ...extraKeywords],
            badge: isCurrent ? options.currentBadge : isQuick ? options.quickToggleBadge : undefined,
            active: isCurrent,
        };
        if (isQuick) quickItem = item;
        else if (isCurrent) currentItem = item;
        else rest.push(item);
    }

    if (quickItem) ordered.push(quickItem);
    if (currentItem) ordered.push(currentItem);
    ordered.push(...rest);
    return ordered;
}

/** 根据当前页面状态、快捷键与浏览器能力构建完整的命令目录。 */
export function buildDefaultCommandCatalog(context: CommandCatalogContext): CommandPaletteItem[] {
    const t = context.translate;
    const isBilingual = context.displayMode === 1;
    const onLabel = t('commandPalette.status.on');
    const offLabel = t('commandPalette.status.off');

    return [
        {
            id: 'toggle-full-page',
            category: 'translate',
            title: context.fullPageActive
                ? t('commandPalette.action.restorePage')
                : t('commandPalette.action.translatePage'),
            description: t('commandPalette.action.toggleFullPageDesc'),
            keywords: ['全文翻译', '网页翻译', '恢复原文', 'quanwenfanyi', 'fanyi', 'huifu', 'translate', 'restore', 'page', 'full'],
            shortcut: context.shortcuts?.fullPage,
            badge: context.fullPageActive ? t('commandPalette.status.translated') : undefined,
        },
        {
            id: 'toggle-whole-page-replace',
            category: 'translate',
            title: context.wholePageReplaceActive
                ? t('wholePageTranslate.command.restoreTitle')
                : t('wholePageTranslate.command.title'),
            description: t('wholePageTranslate.command.description'),
            keywords: ['极简整页翻译', '单语替换', 'google translate', '谷歌翻译', '整页替换', 'tihuan', 'zhengye', 'replace', 'whole', 'page'],
            shortcut: context.shortcuts?.wholePageReplace,
            badge: context.wholePageReplaceActive ? t('commandPalette.status.translated') : undefined,
            available: context.canWholePageReplace !== false,
        },
        {
            id: 'open-google-web-translate',
            category: 'translate',
            title: t('wholePageTranslate.command.openGoogleWebTitle'),
            description: t('wholePageTranslate.command.openGoogleWebDescription'),
            keywords: t('wholePageTranslate.command.openGoogleWebKeywords').split(/\s+/u).filter(Boolean),
            available: context.canOpenGoogleWebTranslate === true,
        },
        {
            id: 'switch-display-mode',
            category: 'translate',
            title: isBilingual
                ? t('commandPalette.action.switchToTranslationOnly')
                : t('commandPalette.action.switchToBilingual'),
            description: t('commandPalette.action.switchDisplayModeDesc'),
            keywords: ['双语模式', '仅译文', '显示模式', 'shuangyu', 'jinyiwen', 'bilingual', 'translation only', 'display', 'mode'],
            badge: isBilingual ? t('commandPalette.status.bilingual') : t('commandPalette.status.translationOnly'),
        },
        {
            id: 'switch-service',
            category: 'translate',
            title: t('commandPalette.action.switchService'),
            description: t('commandPalette.action.switchServiceDesc'),
            keywords: [
                '切换翻译服务', '翻译引擎', '翻译服务', '模型', '服务商',
                'qiehuanfuwu', 'fanyifuwu', 'fanyiyinqing', 'fuwu',
                'switch', 'service', 'engine', 'provider', 'model',
                ...(context.currentServiceLabel ? [context.currentServiceLabel] : []),
            ],
            badge: context.currentServiceLabel,
            hasSubmenu: true,
            available: context.canSwitchService !== false,
        },
        {
            id: 'switch-target-language',
            category: 'translate',
            title: t('commandPalette.action.switchTargetLanguage'),
            description: t('commandPalette.action.switchTargetLanguageDesc'),
            keywords: [
                '切换目标语言', '目标语言', '译文语言', '中英切换',
                'qiehuanyuyan', 'mubiaoyuyan', 'yuyan',
                'switch', 'target', 'language', 'lang', 'english', 'chinese',
                ...(context.currentTargetLanguageLabel ? [context.currentTargetLanguageLabel] : []),
            ],
            badge: context.currentTargetLanguageLabel,
            hasSubmenu: true,
            available: context.canSwitchTargetLanguage !== false,
        },
        {
            id: 'switch-video-subtitle-mode',
            category: 'translate',
            title: t('commandPalette.action.switchVideoSubtitleMode.title'),
            description: t('commandPalette.action.switchVideoSubtitleMode.description'),
            keywords: ['视频字幕', '原始字幕', '仅原文', '双语字幕', '关闭字幕', 'video subtitle', 'original captions', 'bilingual', 'listening', 'zimu'],
            shortcut: context.shortcuts?.videoSubtitleMode,
            badge: context.videoSubtitleModeLabel,
            available: context.canSwitchVideoSubtitleMode === true,
        },
        {
            id: 'start-section-translation',
            category: 'translate',
            title: t('commandPalette.action.sectionTranslation'),
            description: t('commandPalette.action.sectionTranslationDesc'),
            keywords: ['局部翻译', '区域翻译', '选区翻译', 'jubufanyi', 'quyu', 'section', 'region', 'partial'],
            shortcut: context.shortcuts?.section,
            available: context.canSectionTranslate !== false,
        },
        {
            id: 'start-area-translation',
            category: 'translate',
            title: t('commandPalette.action.areaTranslation'),
            description: t('commandPalette.action.areaTranslationDesc'),
            keywords: ['圈选翻译', '截图翻译', 'ocr', 'quanxuanfanyi', 'jietu', 'area', 'screenshot', 'capture'],
            shortcut: context.shortcuts?.area,
            available: context.canAreaTranslate,
        },
        {
            id: 'open-sidepanel',
            category: 'workspace',
            title: t('commandPalette.action.openSidepanel'),
            description: t('commandPalette.action.openSidepanelDesc'),
            keywords: ['侧边栏翻译', '翻译中心', 'cebianlan', 'sidepanel', 'sidebar', 'panel'],
            available: context.canOpenSidepanel,
        },
        {
            id: 'open-translation-center',
            category: 'workspace',
            title: t('commandPalette.action.openTranslationCenter'),
            description: t('commandPalette.action.openTranslationCenterDesc'),
            keywords: ['翻译中心', '多服务对比', '对比翻译', 'fanyizhongxin', 'duibi', 'translation', 'center', 'compare'],
            available: context.canOpenTranslationCenter !== false,
        },
        {
            id: 'open-glossary',
            category: 'workspace',
            title: t('commandPalette.action.openGlossary'),
            description: t('commandPalette.action.openGlossaryDesc'),
            keywords: ['术语库', '专业术语', '固定译名', 'shuyuku', 'shuyu', 'glossary', 'terminology', 'terms'],
            available: context.canOpenGlossary !== false,
        },
        {
            id: 'open-document-translation',
            category: 'workspace',
            title: t('commandPalette.action.openDocument'),
            description: t('commandPalette.action.openDocumentDesc'),
            keywords: ['文档翻译', 'pdf', 'epub', 'docx', 'wendangfanyi', 'document', 'file', 'paper'],
            available: context.canOpenDocument,
        },
        {
            id: 'open-reader-mode',
            category: 'workspace',
            title: t('commandPalette.action.openReader'),
            description: t('commandPalette.action.openReaderDesc'),
            keywords: ['阅读器', '正文', '提取', '翻译阅读', 'reader', 'article', 'extract', 'readable'],
            available: context.canOpenReaderMode === true,
        },
        {
            id: 'open-learning-center',
            category: 'workspace',
            title: t('commandPalette.action.openLearningCenter'),
            description: t('commandPalette.action.openLearningCenterDesc'),
            keywords: ['学习中心', '单词本', '生词本', 'xuexizhongxin', 'danciben', 'vocabulary', 'learning', 'wordbook', 'flashcard'],
        },
        {
            id: 'open-settings',
            category: 'workspace',
            title: t('commandPalette.action.openSettings'),
            description: t('commandPalette.action.openSettingsDesc'),
            keywords: ['完整设置', '设置中心', '偏好设置', 'shezhi', 'settings', 'options', 'preferences', 'config'],
        },
        {
            id: 'clear-translation-cache',
            category: 'workspace',
            title: t('commandPalette.action.clearTranslationCache'),
            description: t('commandPalette.action.clearTranslationCacheDesc'),
            keywords: ['清除翻译缓存', '清空缓存', '刷新缓存', 'qingchuhuancun', 'huancun', 'clear', 'cache', 'flush', 'reset'],
            available: context.canClearTranslationCache !== false,
        },
        ...(context.canOpenWritingAssistant !== undefined ? [{
            id: 'open-writing-assistant' as const,
            category: 'workspace' as const,
            title: t('inputWriting.writing.commandOpen'),
            description: t('inputWriting.writing.commandOpenDesc'),
            keywords: ['打开写作助手', '写作助手', '写回复', '润色', '起草', 'xiezuozhushou', 'dakaixiezuo', 'writing', 'assistant', 'compose', 'draft', 'reply', 'polish'],
            shortcut: context.shortcuts?.writingHotkey,
            available: context.canOpenWritingAssistant,
        }] : []),
        {
            id: 'toggle-site-always-translate',
            category: 'toggle',
            title: t('commandPalette.action.toggleSiteAlwaysTranslate'),
            description: t('commandPalette.action.toggleSiteAlwaysTranslateDesc'),
            keywords: ['始终翻译当前网站', '自动翻译此站', '网站规则', 'shizhongfanyi', 'zidongfanyi', 'wangzhan', 'always', 'translate', 'site', 'domain', 'auto'],
            badge: context.siteAlwaysTranslateEnabled ? onLabel : offLabel,
            available: context.canToggleSiteRules !== false,
        },
        {
            id: 'toggle-site-disable',
            category: 'toggle',
            title: t('commandPalette.action.toggleSiteDisable'),
            description: t('commandPalette.action.toggleSiteDisableDesc'),
            keywords: ['在当前网站禁用扩展', '禁用此网站', '暂停扩展', '网站禁用', 'jinyongwangzhan', 'jinyongkuozhan', 'zanting', 'disable', 'site', 'domain', 'pause', 'blacklist'],
            badge: context.siteDisabledEnabled
                ? t('commandPalette.status.siteDisabled')
                : t('commandPalette.status.siteNotDisabled'),
            available: context.canToggleSiteRules !== false,
        },
        {
            id: 'toggle-floating-ball',
            category: 'toggle',
            title: t('commandPalette.action.toggleFloatingBall'),
            description: t('commandPalette.action.toggleFloatingBallDesc'),
            keywords: ['悬浮球', 'xuanfuqiu', 'floating', 'ball', 'bubble'],
            badge: context.floatingBallEnabled ? onLabel : offLabel,
        },
        {
            id: 'toggle-smart-highlight',
            category: 'toggle',
            title: t('commandPalette.action.toggleSmartHighlight'),
            description: t('commandPalette.action.toggleSmartHighlightDesc'),
            keywords: ['智能高亮', '信息高亮', 'zhinenggaoliang', 'gaoliang', 'smart', 'highlight', 'information'],
            shortcut: context.shortcuts?.smartHighlight,
            badge: context.smartHighlightEnabled ? onLabel : offLabel,
            available: context.canSmartHighlight,
        },
        {
            id: 'toggle-writing-assistant',
            category: 'toggle',
            title: t('commandPalette.action.toggleWritingAssistant'),
            description: t('commandPalette.action.toggleWritingAssistantDesc'),
            keywords: ['写作助手', '润色', 'xiezuozhushou', 'writing', 'assistant', 'compose', 'polish'],
            badge: context.writingAssistantEnabled ? onLabel : offLabel,
        },
    ];
}
