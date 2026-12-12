/**
 * @file tests/hotkeyConflicts.test.ts
 * 文件职责：验证全功能快捷键冲突统一解析模块、八语言输入与写作文案目录以及写作助手设置导航目标的完整性。
 * 主要内容：覆盖 collectReservedHotkeyOwners 与 findHotkeyConflict 的全部 13 类功能分支、禁用/空值/大小写无关匹配与排除自身规则；验证 inputWriting 八语资源键集与插值参数完全一致；覆盖 useTranslationShortcutSettings 对统一冲突源的新增功能标签解析及 navigation.ts 写作助手搜索直达。
 * 模块边界：仅验证纯配置冲突、静态多语言目录与快捷键设置 composable，不依赖浏览器存储或真实网络请求。
 */
import {effectScope, ref} from 'vue';
import {describe, expect, it, vi} from 'vitest';
import {Config} from '@/src/core/config/model';
import {collectReservedHotkeyOwners, findHotkeyConflict} from '@/src/core/config/hotkeyConflicts';
import {inputWritingChineseMessages, inputWritingMessages} from '@/src/core/i18n/messages/inputWriting';
import {UI_LANGUAGE_OPTIONS} from '@/src/core/i18n/language';
import {filterSettingsSearchTargets, resolveSettingsPanel, settingsPagePanels} from '@/src/features/settings/model/navigation';

vi.mock('element-plus', () => ({ElMessage: Object.assign(vi.fn(), {warning: vi.fn(), success: vi.fn()})}));
vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        t: (key: string, params?: Record<string, unknown>) => `${key}${params ? JSON.stringify(params) : ''}`,
        translateLegacy: (value: string) => value,
    }),
}));

describe('hotkeyConflicts 全功能快捷键冲突统一解析', () => {
    it('收集全部 13 类已启用功能的快捷键占用者，并按开关与空值安全过滤', () => {
        const config = new Config();
        config.hotkey = 'custom';
        config.customHotkey = 'Alt+X';
        config.floatingBallHotkey = 'Alt+T';
        config.disableSelectionTranslator = false;
        config.selectionTranslatorMode = 'bilingual';
        config.selectionTranslatorTrigger = 'custom';
        config.customSelectionTranslatorHotkey = 'Alt+Q';
        config.selectionClickSelectEnabled = true;
        config.selectionClickSelectHotkey = 'Alt+Shift+S';
        config.selectionAreaEnabled = true;
        config.selectionAreaHotkey = 'Shift+Z';
        config.paragraphCopyEnabled = true;
        config.paragraphCopyHotkey = 'Alt+C';
        config.sectionTranslationHotkeyEnabled = true;
        config.sectionTranslationHotkey = 'Alt+R';
        config.informationHighlight = {...config.informationHighlight, hotkeyEnabled: true, hotkey: 'Alt+H'};
        config.inputBoxTranslationTrigger = 'custom';
        config.customInputBoxTranslationHotkey = 'Alt+Enter';
        config.videoSubtitleModeHotkeyEnabled = true;
        config.videoSubtitleModeHotkey = 'Alt+M';
        config.writing = {...config.writing, enabled: true, writingHotkey: 'Alt+Shift+W'};
        config.commandPaletteEnabled = true;
        config.commandPaletteHotkey = 'Alt+K';
        config.quickTranslationProfiles = [
            {
                id: 'p-hover', enabled: true, action: 'hover', hotkey: 'Alt+1',
                service: '', model: '', targetLanguage: '', displayMode: 'inherit', fullPageMode: 'inherit',
            },
            {
                id: 'p-full', enabled: true, action: 'full-page', hotkey: 'Alt+2',
                service: '', model: '', targetLanguage: '', displayMode: 'inherit', fullPageMode: 'inherit',
            },
            {
                id: 'p-section', enabled: true, action: 'section', hotkey: 'Alt+3',
                service: '', model: '', targetLanguage: '', displayMode: 'inherit', fullPageMode: 'inherit',
            },
            {
                id: 'p-off', enabled: false, action: 'hover', hotkey: 'Alt+4',
                service: '', model: '', targetLanguage: '', displayMode: 'inherit', fullPageMode: 'inherit',
            },
            {
                id: 'p-empty', enabled: true, action: 'hover', hotkey: '',
                service: '', model: '', targetLanguage: '', displayMode: 'inherit', fullPageMode: 'inherit',
            },
        ];

        const owners = collectReservedHotkeyOwners(config);
        expect(owners.map(item => [item.featureId, item.hotkey])).toEqual([
            ['hover', 'Alt+X'],
            ['fullPage', 'Alt+T'],
            ['selection', 'Alt+Q'],
            ['clickSelection', 'Alt+Shift+S'],
            ['area', 'Shift+Z'],
            ['paragraphCopy', 'Alt+C'],
            ['sectionTranslation', 'Alt+R'],
            ['informationHighlight', 'Alt+H'],
            ['inputBox', 'Alt+Enter'],
            ['videoSubtitleMode', 'Alt+M'],
            ['writing', 'Alt+Shift+W'],
            ['commandPalette', 'Alt+K'],
            ['wholePageTranslate', 'Alt+Shift+T'],
            ['quickProfile', 'Alt+1'],
            ['quickProfile', 'Alt+2'],
            ['quickProfile', 'Alt+3'],
        ]);

        const fullPageProfile = owners.find(item => item.hotkey === 'Alt+2')!;
        expect(fullPageProfile).toMatchObject({
            featureId: 'quickProfile',
            labelKey: 'inputWriting.conflicts.quickProfile',
            profileAction: 'full-page',
            profileActionKey: 'fullPage',
        });

        // 大小写无关冲突查询与排除自身
        expect(findHotkeyConflict(config, 'alt+m')).toMatchObject({
            featureId: 'videoSubtitleMode',
            labelKey: 'inputWriting.conflicts.videoSubtitleMode',
        });
        expect(findHotkeyConflict(config, 'alt+m', 'videoSubtitleMode')).toBeNull();
        expect(findHotkeyConflict(config, 'alt+shift+w', 'writing')).toBeNull();
        expect(findHotkeyConflict(config, 'alt+shift+w', 'inputBox')).toMatchObject({featureId: 'writing'});
        expect(findHotkeyConflict(config, 'Alt+4')).toBeNull();
        expect(findHotkeyConflict(config, 'Ctrl+Shift+9')).toBeNull();
        expect(findHotkeyConflict(config, '')).toBeNull();
        expect(findHotkeyConflict(config, '   ')).toBeNull();
        expect(findHotkeyConflict(config, null)).toBeNull();
    });

    it('所有功能禁用或字段缺失时返回空列表且不抛错', () => {
        const config = new Config();
        config.hotkey = 'none';
        config.floatingBallHotkey = 'none';
        config.disableSelectionTranslator = true;
        config.selectionTranslatorMode = 'disabled';
        config.selectionClickSelectEnabled = false;
        config.selectionAreaEnabled = false;
        config.paragraphCopyEnabled = false;
        config.sectionTranslationHotkeyEnabled = false;
        config.informationHighlight = {...config.informationHighlight, hotkeyEnabled: true, hotkey: undefined as unknown as string};
        config.inputBoxTranslationTrigger = 'disabled';
        config.videoSubtitleModeHotkeyEnabled = false;
        config.writing = {...config.writing, enabled: false};
        config.commandPaletteEnabled = false;
        config.wholePageTranslateEnabled = false;
        config.quickTranslationProfiles = undefined as unknown as Config['quickTranslationProfiles'];

        expect(collectReservedHotkeyOwners(config)).toEqual([]);

        config.informationHighlight = undefined as unknown as Config['informationHighlight'];
        expect(collectReservedHotkeyOwners(config)).toEqual([]);
    });

    it('useTranslationShortcutSettings 通过统一冲突源识别圈选、段落复制、局部翻译与智能高亮占用', async () => {
        const {useTranslationShortcutSettings} = await import('@/src/features/settings/ui/useTranslationShortcutSettings');
        const config = ref(new Config());
        config.value.selectionAreaEnabled = true;
        config.value.selectionAreaHotkey = 'Shift+Z';
        config.value.paragraphCopyEnabled = true;
        config.value.paragraphCopyHotkey = 'Alt+C';
        config.value.sectionTranslationHotkeyEnabled = true;
        config.value.sectionTranslationHotkey = 'Alt+R';
        config.value.informationHighlight = {...config.value.informationHighlight, hotkeyEnabled: true, hotkey: 'Alt+H'};

        const scope = effectScope();
        const shortcuts = scope.run(() => useTranslationShortcutSettings(config))!;
        try {
            expect(shortcuts.validateCustomFullPageHotkey('Shift+Z')).toContain('inputWriting.conflicts.area');
            expect(shortcuts.quickTranslationConflictMessage('Shift+Z')).toBe('');
            expect(shortcuts.quickTranslationConflictMessage('Alt+C')).toContain('inputWriting.conflicts.paragraphCopy');
            expect(shortcuts.quickTranslationConflictMessage('Alt+R')).toContain('inputWriting.conflicts.sectionTranslation');
            expect(shortcuts.quickTranslationConflictMessage('Alt+H')).toContain('inputWriting.conflicts.informationHighlight');
        } finally {
            scope.stop();
        }
    });

    it('鼠标指针手势（DoubleClick/LongPress/MiddleClick）在全文与悬浮间互相检测冲突，且不与键盘热键误冲突', async () => {
        const {isPointerGestureShortcut, POINTER_GESTURE_SHORTCUTS} = await import('@/src/core/hotkey');
        expect(POINTER_GESTURE_SHORTCUTS).toEqual(['DoubleClick', 'LongPress', 'MiddleClick']);
        expect(isPointerGestureShortcut('DoubleClick')).toBe(true);
        expect(isPointerGestureShortcut(' LongPress ')).toBe(true);
        expect(isPointerGestureShortcut('MiddleClick')).toBe(true);
        expect(isPointerGestureShortcut('Alt+T')).toBe(false);
        expect(isPointerGestureShortcut(null)).toBe(false);

        const config = new Config();
        config.hotkey = 'DoubleClick';
        config.floatingBallHotkey = 'MiddleClick';

        expect(findHotkeyConflict(config, 'DoubleClick', 'fullPage')).toMatchObject({
            featureId: 'hover',
            hotkey: 'DoubleClick',
        });
        expect(findHotkeyConflict(config, 'DoubleClick', 'hover')).toBeNull();
        expect(findHotkeyConflict(config, 'MiddleClick', 'hover')).toMatchObject({
            featureId: 'fullPage',
            hotkey: 'MiddleClick',
        });
        expect(findHotkeyConflict(config, 'LongPress', 'fullPage')).toBeNull();
        expect(findHotkeyConflict(config, 'Alt+T', 'fullPage')).toBeNull();
    });
});

describe('inputWriting 八语言静态文案目录完整性', () => {
    const placeholders = (text: string) => [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/gu)].map(match => match[1]).sort();

    it('全部 8 种语言的 key 集合、非空文本与插值占位符保持完全一致', () => {
        const expectedKeys = Object.keys(inputWritingChineseMessages).sort();
        expect(expectedKeys.length).toBeGreaterThan(100);
        expect(inputWritingMessages['zh-CN']).toBe(inputWritingChineseMessages);

        for (const {value: locale} of UI_LANGUAGE_OPTIONS) {
            const catalog = inputWritingMessages[locale];
            expect(Object.keys(catalog).sort(), locale).toEqual(expectedKeys);
            for (const key of expectedKeys) {
                expect(catalog[key].trim(), `${locale}:${key}`).not.toBe('');
                expect(placeholders(catalog[key]), `${locale}:${key}`).toEqual(placeholders(inputWritingChineseMessages[key as keyof typeof inputWritingChineseMessages]));
                if (locale !== 'zh-CN' && locale !== 'zh-TW' && locale !== 'ja-JP') {
                    expect(catalog[key], `${locale}:${key}`).not.toMatch(/[\u3400-\u9fff]/u);
                }
            }
        }
    });
});

describe('navigation 写作助手搜索直达目标', () => {
    it('搜索写作助手定位到 settings-writing 的 writing-assistant-settings 面板且移除废弃角色词条', () => {
        const matches = filterSettingsSearchTargets('写作助手');
        expect(matches.some(item => item.id === 'writing-assistant' && item.sectionId === 'settings-writing' && item.targetId === 'writing-assistant-settings')).toBe(true);
        expect(resolveSettingsPanel('settings-writing', 'writing-assistant-settings')).toBe('writing');
        const writingPanel = settingsPagePanels['settings-writing'].find(item => item.id === 'writing')!;
        expect(writingPanel.searchTerms).not.toContain('角色');
    });
});
