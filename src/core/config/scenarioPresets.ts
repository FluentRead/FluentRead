/**
 * @file src/core/config/scenarioPresets.ts
 * 文件职责：定义面向五大核心使用场景的配置预设目录，以及非破坏性单选一键应用、多选合并、旧场景别名兼容和满足状态判定逻辑。
 * 主要内容：提供学术论文、技术文档、社媒信息流、漫画、追剧学外语五类场景定义（含图标与精简能力标签键）；实现 buildScenarioPresetPatch 与 isScenarioPresetSatisfied 纯函数，支持单场景一键直达与多选叠加，并严格保留用户已有密钥、自定义规则、已设快捷键与排除标签。
 * 模块边界：本文件属于 core 纯配置领域层，只依赖配置模型类型与不可变数据结构，不读写浏览器存储、不发起网络请求、不挂载任何 Vue 组件。
 */
import type {Config} from './model';

export type ScenarioPresetId =
    | 'academic'
    | 'developer'
    | 'social-feed'
    | 'manga'
    | 'video-learning';

export interface ScenarioPresetDefinition {
    readonly id: ScenarioPresetId;
    readonly icon: string;
    readonly titleKey: string;
    readonly shortHintKey: string;
    readonly descriptionKey: string;
    readonly chipKeys: readonly string[];
    readonly highlightKeys: readonly string[];
}

export const DEVELOPER_PROTECTED_TAGS: readonly string[] = ['code', 'pre', 'kbd', 'samp'];

export const SCENARIO_PRESETS: readonly ScenarioPresetDefinition[] = [
    {
        id: 'academic',
        icon: 'graduation',
        titleKey: 'scenarioPresets.academic.title',
        shortHintKey: 'scenarioPresets.academic.shortHint',
        descriptionKey: 'scenarioPresets.academic.description',
        chipKeys: [
            'scenarioPresets.chips.bilingualSentence',
            'scenarioPresets.chips.glossary',
            'scenarioPresets.chips.aiContext',
        ],
        highlightKeys: [
            'scenarioPresets.features.bilingualSentenceHighlight',
            'scenarioPresets.features.glossary',
            'scenarioPresets.features.aiContext',
            'scenarioPresets.features.documentGuidance',
        ],
    },
    {
        id: 'developer',
        icon: 'code',
        titleKey: 'scenarioPresets.developer.title',
        shortHintKey: 'scenarioPresets.developer.shortHint',
        descriptionKey: 'scenarioPresets.developer.description',
        chipKeys: [
            'scenarioPresets.chips.preserveCode',
            'scenarioPresets.chips.hoverTranslate',
            'scenarioPresets.chips.sectionTranslate',
        ],
        highlightKeys: [
            'scenarioPresets.features.preserveInlineCode',
            'scenarioPresets.features.hoverTranslation',
            'scenarioPresets.features.sectionTranslation',
            'scenarioPresets.features.selectionTranslation',
        ],
    },
    {
        id: 'social-feed',
        icon: 'message',
        titleKey: 'scenarioPresets.socialFeed.title',
        shortHintKey: 'scenarioPresets.socialFeed.shortHint',
        descriptionKey: 'scenarioPresets.socialFeed.description',
        chipKeys: [
            'scenarioPresets.chips.hoverTranslate',
            'scenarioPresets.chips.inputTranslate',
            'scenarioPresets.chips.imageHover',
        ],
        highlightKeys: [
            'scenarioPresets.features.bilingualDisplay',
            'scenarioPresets.features.hoverTranslation',
            'scenarioPresets.features.selectionTranslation',
            'scenarioPresets.features.inputTranslation',
            'scenarioPresets.features.imageHoverTranslation',
            'scenarioPresets.features.floatingBall',
        ],
    },
    {
        id: 'manga',
        icon: 'image',
        titleKey: 'scenarioPresets.manga.title',
        shortHintKey: 'scenarioPresets.manga.shortHint',
        descriptionKey: 'scenarioPresets.manga.description',
        chipKeys: [
            'scenarioPresets.chips.imageHover',
            'scenarioPresets.chips.mangaContinuous',
            'scenarioPresets.chips.floatingBall',
        ],
        highlightKeys: [
            'scenarioPresets.features.imageMangaTranslation',
            'scenarioPresets.features.imageHoverTranslation',
            'scenarioPresets.features.floatingBall',
        ],
    },
    {
        id: 'video-learning',
        icon: 'film',
        titleKey: 'scenarioPresets.videoLearning.title',
        shortHintKey: 'scenarioPresets.videoLearning.shortHint',
        descriptionKey: 'scenarioPresets.videoLearning.description',
        chipKeys: [
            'scenarioPresets.chips.videoSubtitles',
            'scenarioPresets.chips.dictionaryVocab',
            'scenarioPresets.chips.smartHighlight',
        ],
        highlightKeys: [
            'scenarioPresets.features.videoBilingualSubtitles',
            'scenarioPresets.features.selectionDictionarySpeech',
            'scenarioPresets.features.vocabularyReencounter',
            'scenarioPresets.features.smartHighlight',
        ],
    },
] as const;

const SCENARIO_PRESET_ID_SET: ReadonlySet<string> = new Set(SCENARIO_PRESETS.map((preset) => preset.id));

const LEGACY_SCENARIO_PRESET_ALIASES: Readonly<Record<string, ScenarioPresetId>> = {
    'language-learning': 'video-learning',
    'media-manga': 'manga',
    'cross-border': 'social-feed',
};

export type ScenarioPresetCurrentConfig = Pick<
    Config,
    | 'display'
    | 'hotkey'
    | 'excludedTags'
    | 'bilingualSentenceHighlightEnabled'
    | 'glossaryEnabled'
    | 'enableAIContext'
    | 'sectionTranslationHotkeyEnabled'
    | 'selectionTranslatorMode'
    | 'disableSelectionTranslator'
    | 'selectionTranslatorBidirectional'
    | 'vocabularyBookEnabled'
    | 'vocabularyReencounterEnabled'
    | 'informationHighlight'
    | 'videoTranslationEnabled'
    | 'videoSubtitleVisible'
    | 'videoSubtitleDisplayMode'
    | 'disableImageTranslator'
    | 'imageTranslationHoverEnabled'
    | 'imageTranslationMangaEnabled'
    | 'disableFloatingBall'
    | 'inputBoxTranslationTrigger'
>;

export interface ScenarioPresetPatchResult {
    readonly scenarioIds: readonly ScenarioPresetId[];
    readonly patch: Partial<Config>;
    readonly changedKeys: readonly (keyof Config)[];
    readonly featureSummaryKeys: readonly string[];
    readonly alreadySatisfied: boolean;
}

export function isScenarioPresetId(value: unknown): value is ScenarioPresetId {
    return typeof value === 'string' && SCENARIO_PRESET_ID_SET.has(value);
}

/** 按目录顺序去重、过滤无效标识并兼容历史场景别名，确保多选组合结果稳定可复现。 */
export function normalizeScenarioPresetIds(ids: readonly unknown[]): ScenarioPresetId[] {
    const selected = new Set<ScenarioPresetId>();
    for (const id of ids) {
        if (isScenarioPresetId(id)) {
            selected.add(id);
        } else if (typeof id === 'string' && Object.hasOwn(LEGACY_SCENARIO_PRESET_ALIASES, id)) {
            selected.add(LEGACY_SCENARIO_PRESET_ALIASES[id]);
        }
    }
    return SCENARIO_PRESETS
        .map((preset) => preset.id)
        .filter((id) => selected.has(id));
}

function mergeExcludedTags(current: readonly string[] | undefined, required: readonly string[]): string[] {
    const existing = Array.isArray(current) ? current : [];
    const normalizedExisting = new Set(existing.map((tag) => tag.trim().toLowerCase()).filter(Boolean));
    const additions = required.filter((tag) => !normalizedExisting.has(tag.toLowerCase()));
    return additions.length > 0 ? [...existing, ...additions] : [...existing];
}

/**
 * 按选中的一个或多个场景生成最小且非破坏性的配置补丁：
 * 绝不清空或覆盖用户 API Key、服务地址、自定义服务、站点规则或已有快捷键，只补全所选场景需要的阅读能力。
 */
export function buildScenarioPresetPatch(
    scenarioIds: readonly unknown[],
    currentConfig: ScenarioPresetCurrentConfig,
): ScenarioPresetPatchResult {
    const normalizedIds = normalizeScenarioPresetIds(scenarioIds);
    const patch: Partial<Config> = {};
    const featureSummarySet = new Set<string>();

    const enableBilingualDisplay = () => {
        if (currentConfig.display !== 1) patch.display = 1;
    };
    const enableHoverHotkey = () => {
        if (!currentConfig.hotkey || currentConfig.hotkey === 'none') patch.hotkey = 'Control';
    };
    const enableSelectionTranslator = () => {
        if (currentConfig.disableSelectionTranslator !== false) patch.disableSelectionTranslator = false;
        if (currentConfig.selectionTranslatorMode === 'disabled') patch.selectionTranslatorMode = 'bilingual';
    };
    const enableSmartHighlight = () => {
        if (currentConfig.informationHighlight?.enabled !== true) {
            patch.informationHighlight = {
                ...currentConfig.informationHighlight,
                enabled: true,
            };
        }
    };
    const enableVideoSubtitles = () => {
        if (currentConfig.videoTranslationEnabled !== true) patch.videoTranslationEnabled = true;
        if (currentConfig.videoSubtitleVisible !== true) patch.videoSubtitleVisible = true;
        if (currentConfig.videoSubtitleDisplayMode !== 'bilingual') patch.videoSubtitleDisplayMode = 'bilingual';
    };
    const enableImageHover = () => {
        if (currentConfig.disableImageTranslator !== false) patch.disableImageTranslator = false;
        if (currentConfig.imageTranslationHoverEnabled !== true) patch.imageTranslationHoverEnabled = true;
    };
    const enableFloatingBall = () => {
        if (currentConfig.disableFloatingBall !== false) patch.disableFloatingBall = false;
    };

    for (const id of normalizedIds) {
        const preset = SCENARIO_PRESETS.find((item) => item.id === id)!;
        for (const key of preset.highlightKeys) featureSummarySet.add(key);

        if (id === 'academic') {
            enableBilingualDisplay();
            enableSelectionTranslator();
            if (currentConfig.bilingualSentenceHighlightEnabled !== true) patch.bilingualSentenceHighlightEnabled = true;
            if (currentConfig.glossaryEnabled !== true) patch.glossaryEnabled = true;
            if (currentConfig.enableAIContext !== true) patch.enableAIContext = true;
            enableSmartHighlight();
        } else if (id === 'developer') {
            enableBilingualDisplay();
            enableSelectionTranslator();
            enableHoverHotkey();
            if (currentConfig.sectionTranslationHotkeyEnabled !== true) patch.sectionTranslationHotkeyEnabled = true;
            const mergedTags = mergeExcludedTags(currentConfig.excludedTags, DEVELOPER_PROTECTED_TAGS);
            if (mergedTags.length !== (currentConfig.excludedTags?.length ?? 0)) {
                patch.excludedTags = mergedTags;
            }
        } else if (id === 'social-feed') {
            enableBilingualDisplay();
            enableHoverHotkey();
            enableSelectionTranslator();
            if (!currentConfig.inputBoxTranslationTrigger || currentConfig.inputBoxTranslationTrigger === 'disabled') {
                patch.inputBoxTranslationTrigger = 'triple_space';
            }
            enableImageHover();
            enableFloatingBall();
        } else if (id === 'manga') {
            enableImageHover();
            if (currentConfig.imageTranslationMangaEnabled !== true) patch.imageTranslationMangaEnabled = true;
            enableFloatingBall();
        } else {
            enableVideoSubtitles();
            enableSelectionTranslator();
            if (currentConfig.selectionTranslatorBidirectional !== true) patch.selectionTranslatorBidirectional = true;
            if (currentConfig.vocabularyBookEnabled !== true) patch.vocabularyBookEnabled = true;
            if (currentConfig.vocabularyReencounterEnabled !== true) patch.vocabularyReencounterEnabled = true;
            enableSmartHighlight();
        }
    }

    const changedKeys = Object.keys(patch) as (keyof Config)[];
    return {
        scenarioIds: normalizedIds,
        patch,
        changedKeys,
        featureSummaryKeys: [...featureSummarySet],
        alreadySatisfied: normalizedIds.length > 0 && changedKeys.length === 0,
    };
}

/** 判定当前配置是否已完整满足指定场景的全部推荐项，用于卡片徽章状态展示。 */
export function isScenarioPresetSatisfied(
    scenarioId: ScenarioPresetId,
    currentConfig: ScenarioPresetCurrentConfig,
): boolean {
    return buildScenarioPresetPatch([scenarioId], currentConfig).alreadySatisfied;
}
