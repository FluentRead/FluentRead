/**
 * @file src/features/glossary/model/glossaryViewModel.ts
 * 文件职责：提供术语库工作区的纯视图模型辅助函数，将语言选项、范围摘要、域名校验、容量计算及内置词库筛选与 Vue 界面解耦。
 * 主要内容：基于共享翻译目录构建去重多语种选项并格式化范围徽标；校验每行域名输入并去重；以单次遍历统计词库与词条容量，以 Map 实现 O(1) 内置词库安装态查询，并支持按名称、说明与词条搜索内置词库。
 * 模块边界：纯 TypeScript 计算逻辑，不访问 DOM、浏览器存储、网络或 Vue 响应式状态；供术语库界面组件与 composable 共用。
 */
import {getMultilingualTargetLanguageLabel, options} from '@/src/core/config/catalog';
import {GLOSSARY_LIMITS, normalizeGlossaryDomain, type GlossaryLibrary} from '@/src/core/glossary';
import type {BuiltinGlossary} from '@/src/core/glossary/builtins';
import type {UiLanguage} from '@/src/core/i18n';

export interface GlossaryLanguageOption {
    readonly value: string;
    readonly label: string;
}

export interface GlossaryScopeSummary {
    readonly languageLabel: string;
    readonly domainLabel: string;
    readonly domainTitle: string;
    readonly hasDomainFilter: boolean;
}

export interface GlossaryCapacitySnapshot {
    readonly libraryCount: number;
    readonly totalEntries: number;
    readonly atLibraryLimit: boolean;
    readonly isAtEntryLimit: (library?: Pick<GlossaryLibrary, 'entries'>) => boolean;
    readonly canAddLibraryEntries: (entryCount: number) => boolean;
}

const EXTRA_GLOSSARY_LANGUAGES = [
    {value: 'de', label: 'Deutsch'},
    {value: 'pt', label: 'Português'},
    {value: 'it', label: 'Italiano'},
] as const;

export function buildBaseLanguageOptions(uiLanguage: UiLanguage): GlossaryLanguageOption[] {
    return [
        ...new Map(
            [...options.to, ...EXTRA_GLOSSARY_LANGUAGES].map(item => [
                item.value.toLowerCase(),
                {
                    value: item.value.toLowerCase(),
                    label: getMultilingualTargetLanguageLabel(item.value, item.label, uiLanguage),
                },
            ]),
        ).values(),
    ];
}

export function withCurrentLanguageOption(
    base: readonly GlossaryLanguageOption[],
    current: string,
): GlossaryLanguageOption[] {
    if (!current || base.some(item => item.value === current)) return [...base];
    return [...base, {value: current, label: current}];
}

export function formatGlossaryLanguageLabel(
    value: string,
    base: readonly GlossaryLanguageOption[],
    anyLabel: string,
): string {
    if (!value) return anyLabel;
    const match = base.find(item => item.value === value);
    return match ? match.label.split(' / ')[0] : value;
}

export function summarizeLibraryScope(
    library: Pick<GlossaryLibrary, 'sourceLanguage' | 'targetLanguage' | 'domains'>,
    base: readonly GlossaryLanguageOption[],
    anyLabel: string,
    allWebsitesLabel: string,
): GlossaryScopeSummary {
    const source = formatGlossaryLanguageLabel(library.sourceLanguage, base, anyLabel);
    const target = formatGlossaryLanguageLabel(library.targetLanguage, base, anyLabel);
    const hasDomainFilter = library.domains.length > 0;
    const domainLabel = hasDomainFilter
        ? `${library.domains[0]}${library.domains.length > 1 ? ` +${library.domains.length - 1}` : ''}`
        : allWebsitesLabel;
    return {
        languageLabel: `${source} → ${target}`,
        domainLabel,
        domainTitle: hasDomainFilter ? library.domains.join(', ') : allWebsitesLabel,
        hasDomainFilter,
    };
}

export function parseGlossaryDomainsInput(raw: string): {ok: true; domains: string[]} | {ok: false} {
    const values = raw.split(/\r?\n/u).map(value => value.trim()).filter(Boolean);
    const normalized = values.map(normalizeGlossaryDomain);
    if (normalized.some(value => !value) || normalized.length > GLOSSARY_LIMITS.domainsPerLibrary) {
        return {ok: false};
    }
    return {ok: true, domains: [...new Set(normalized as string[])]};
}

export function getGlossaryCapacity(libraries: readonly GlossaryLibrary[]): GlossaryCapacitySnapshot {
    const libraryCount = libraries.length;
    const totalEntries = libraries.reduce((count, library) => count + library.entries.length, 0);
    const atLibraryLimit = libraryCount >= GLOSSARY_LIMITS.libraries;
    return {
        libraryCount,
        totalEntries,
        atLibraryLimit,
        isAtEntryLimit: (library) => (library?.entries.length ?? 0) >= GLOSSARY_LIMITS.entriesPerLibrary
            || totalEntries >= GLOSSARY_LIMITS.totalEntries,
        canAddLibraryEntries: (entryCount) => !atLibraryLimit
            && totalEntries + entryCount <= GLOSSARY_LIMITS.totalEntries,
    };
}

export function buildInstalledBuiltinMap(libraries: readonly GlossaryLibrary[]): ReadonlyMap<string, GlossaryLibrary> {
    const installed = new Map<string, GlossaryLibrary>();
    for (const library of libraries) {
        if (library.preset?.id && !installed.has(library.preset.id)) {
            installed.set(library.preset.id, library);
        }
    }
    return installed;
}

export function filterBuiltinGlossaries(
    presets: readonly BuiltinGlossary[],
    query: string,
    resolveName: (preset: BuiltinGlossary) => string,
    resolveDescription: (preset: BuiltinGlossary) => string,
): BuiltinGlossary[] {
    const keyword = query.trim().toLocaleLowerCase();
    if (!keyword) return [...presets];
    return presets.filter(preset =>
        resolveName(preset).toLocaleLowerCase().includes(keyword)
        || resolveDescription(preset).toLocaleLowerCase().includes(keyword)
        || preset.terms.some(([source, target]) =>
            source.toLocaleLowerCase().includes(keyword) || target.toLocaleLowerCase().includes(keyword)),
    );
}

export function getBuiltinIconName(presetId: string): string {
    if (presetId.startsWith('ai')) return 'sparkles';
    if (presetId.startsWith('software')) return 'code';
    if (presetId.startsWith('finance')) return 'chart';
    if (presetId.startsWith('hardware')) return 'sliders';
    if (presetId.startsWith('networking')) return 'globe';
    if (presetId.startsWith('mathematics')) return 'target';
    if (presetId.startsWith('product')) return 'layers';
    return 'book';
}
