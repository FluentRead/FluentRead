/**
 * @file src/features/settings/model/sectionWhitelist.ts
 * 文件职责：提供零 i18n、零搜索词依赖的设置页分区与锚点白名单，供后台 openOptionsHandler 校验导航目标而不拉入 37+ KiB 的 Options 导航与中文目录。
 * 主要内容：导出 NAVIGATION_SECTION_IDS、NavigationSectionId、NAVIGATION_SECTION_ALIASES、SETTINGS_SECTION_TARGETS 与 isAllowedSettingsTarget。
 * 模块边界：仅声明纯静态白名单与 O(1) 查找函数，不依赖 Vue、浏览器 API、searchScoring 或任何文案字典；与 navigation.ts 的一致性由单测严格守卫。
 */

export const NAVIGATION_SECTION_IDS = [
    'settings-general',
    'settings-services',
    'settings-interface',
    'settings-translation',
    'settings-interactions',
    'settings-selection',
    'settings-writing',
    'settings-image-translation',
    'settings-video',
    'settings-sites',
    'settings-glossary',
    'settings-translation-center',
    'settings-vocabulary',
    'settings-translation-stats',
    'settings-advanced',
    'settings-data',
    'settings-about',
] as const;

export type NavigationSectionId = (typeof NAVIGATION_SECTION_IDS)[number];

/** 旧设置入口与历史语义别名统一解析。 */
export const NAVIGATION_SECTION_ALIASES: ReadonlyMap<string, NavigationSectionId> = new Map([
    ['settings-model-usage', 'settings-translation-stats'],
    ['settings-area-translation', 'settings-image-translation'],
    ['settings-harness', 'settings-selection'],
    ['settings-webpage', 'settings-translation'],
    ['settings-shortcuts', 'settings-translation'],
    ['settings-learning-center', 'settings-vocabulary'],
    ['settings-floating-ball', 'settings-interactions'],
    ['settings-context-menu', 'settings-interactions'],
    ['settings-input', 'settings-writing'],
]);

/** 各设置分区允许直达的控件 targetId 白名单，与 navigation.ts 中 settingsSearchTargets 保持严格一致。 */
export const SETTINGS_SECTION_TARGETS: Readonly<Partial<Record<NavigationSectionId, ReadonlySet<string>>>> = {
    'settings-general': new Set([
        'plugin-master-setting',
        'default-service-setting',
        'default-target-language-setting',
        'display-mode-setting',
        'theme-mode-setting',
        'feature-services',
        'command-palette-settings',
        'scenario-presets-settings',
    ]),
    'settings-services': new Set([
        'service-catalog-section',
        'service-model-section',
    ]),
    'settings-interface': new Set([
        'translation-style-settings',
        'translation-appearance-panel',
        'skin-mode-label',
        'settings-interface',
        'popup-layout-modules-tab',
        'interface-font-inter',
    ]),
    'settings-translation': new Set([
        'full-page-settings',
        'ai-context-setting',
        'progress-panel-setting',
        'page-recognition-settings',
        'hover-translation-settings',
        'section-translation-settings',
        'translation-sentence-highlight-style',
        'information-highlight-settings',
        'personal-corrections-settings',
        'paragraph-copy-settings',
        'excluded-language-settings',
        'excluded-tag-settings',
    ]),
    'settings-interactions': new Set([
        'floating-ball-settings',
        'context-menu-settings',
    ]),
    'settings-selection': new Set([
        'selection-trigger-settings',
    ]),
    'settings-writing': new Set([
        'input-translation-settings',
        'writing-assistant-settings',
    ]),
    'settings-image-translation': new Set([
        'settings-image-translation',
        'settings-area-translation',
    ]),
    'settings-video': new Set([
        'video-subtitles-general',
        'video-subtitles-appearance',
        'video-sentence-learning-appearance',
        'video-subtitles-local',
    ]),
    'settings-sites': new Set([
        'site-preferences-heading',
        'site-adaptation-heading',
    ]),
    'settings-glossary': new Set([
        'settings-glossary',
    ]),
    'settings-advanced': new Set([
        'privacy-protection-settings',
        'request-limits-settings',
        'smart-routing-settings',
        'translation-cache-settings',
        'edge-ai-resource-hub',
    ]),
    'settings-data': new Set([
        'cloud-backup-title',
        'recent-config-title',
    ]),
};

/** O(1) 校验 (section, target) 是否属于已注册的设置页控件锚点。 */
export function isAllowedSettingsTarget(section: NavigationSectionId | undefined, target: string): boolean {
    if (!section) return false;
    return SETTINGS_SECTION_TARGETS[section]?.has(target) === true;
}
