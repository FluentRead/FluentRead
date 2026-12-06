/**
 * @file src/core/config/wholePageTranslate.ts
 * 文件职责：定义「极简整页翻译（Google Translate 风格）」的默认开关、独立快捷键预设、顶部翻译条显示策略以及纯归一化与匹配规则，让配置模型、冲突检测、设置界面、命令面板和内容脚本共享同一份领域真值。
 * 主要内容：导出 WHOLE_PAGE_TRANSLATE_PROFILE_ID、DEFAULT_WHOLE_PAGE_TRANSLATE_ENABLED、DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY、WHOLE_PAGE_TRANSLATE_HOTKEY_OPTIONS、WholePageTranslateBarVisibility 与 WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY_VALUES；提供启停开关、预设与自定义快捷键、顶部条可见性归一化，快捷键解析与展示名格式化，键盘事件匹配，以及按当前会话来源判定顶部翻译条是否展示的纯函数。
 * 模块边界：本文件属于 core 纯配置领域层，只依赖 core/hotkey 的解析与匹配能力，不读写浏览器存储、不注册全局监听器、不访问 DOM 也不触发翻译请求。
 */
import {canonicalizeHotkey, matchesHotkey, parseHotkey} from '@/src/core/hotkey';

/** 极简整页翻译会话使用的稳定方案标识，用于区分普通双语全文翻译与单语整页替换会话。 */
export const WHOLE_PAGE_TRANSLATE_PROFILE_ID = '__fluentread_whole_page_replace__';

/** 默认开启极简整页翻译快捷键，默认组合键为 Alt+Shift+T，与常规全文翻译 Alt+T 成对且无冲突。 */
export const DEFAULT_WHOLE_PAGE_TRANSLATE_ENABLED = true;
export const DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY = 'Alt+Shift+T';

/** 顶部轻量翻译条的显示时机：默认仅极简整页模式显示，也可切换为所有全文翻译都显示或隐藏。 */
export const WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY_VALUES = ['mode-only', 'always', 'off'] as const;
export type WholePageTranslateBarVisibility = typeof WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY_VALUES[number];
export const DEFAULT_WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY: WholePageTranslateBarVisibility = 'mode-only';

/** 设置页提供的快捷键预设列表；界面另外追加 custom 选项供自定义录制。 */
export const WHOLE_PAGE_TRANSLATE_HOTKEY_OPTIONS: readonly {value: string; label: string}[] = [
    {value: 'Alt+Shift+T', label: 'Alt+Shift+T / Option+Shift+T'},
    {value: 'Alt+G', label: 'Alt+G / Option+G'},
    {value: 'Ctrl+Shift+Y', label: 'Ctrl+Shift+Y / Control+Shift+Y'},
    {value: 'Shift+T', label: 'Shift+T'},
    {value: 'Ctrl+Alt+G', label: 'Ctrl+Alt+G / Control+Option+G'},
];

const PRESET_HOTKEYS: readonly string[] = WHOLE_PAGE_TRANSLATE_HOTKEY_OPTIONS.map((option) => option.value);

/** 归一化极简整页翻译开关；缺省或非法值回退默认开启。 */
export function normalizeWholePageTranslateEnabled(value: unknown): boolean {
    return typeof value === 'boolean' ? value : DEFAULT_WHOLE_PAGE_TRANSLATE_ENABLED;
}

/** 归一化预设组合键；仅接受预设清单或 custom，其他值回到默认值。 */
export function normalizeWholePageTranslateHotkey(value: unknown): string {
    if (value === 'custom') return 'custom';
    if (typeof value !== 'string') return DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY;
    const canonical = canonicalizeHotkey(value);
    const preset = PRESET_HOTKEYS.find((hotkey) => hotkey.toLocaleLowerCase() === canonical.toLocaleLowerCase());
    return preset ?? DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY;
}

/** 归一化自定义组合键为平台无关写法；非法输入返回空串。 */
export function normalizeCustomWholePageTranslateHotkey(value: unknown): string {
    return typeof value === 'string' ? canonicalizeHotkey(value) : '';
}

/** 返回运行时生效的规范快捷键；选择了 custom 但尚未录得合法组合键时回退默认值。 */
export function resolveWholePageTranslateHotkey(hotkey: unknown, customHotkey: unknown): string {
    const choice = normalizeWholePageTranslateHotkey(hotkey);
    if (choice !== 'custom') return choice;
    return normalizeCustomWholePageTranslateHotkey(customHotkey) || DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY;
}

/** 格式化供设置页、命令面板与提示文案展示的快捷键名称。 */
export function wholePageTranslateHotkeyDisplayName(hotkey: unknown, customHotkey: unknown): string {
    return parseHotkey(resolveWholePageTranslateHotkey(hotkey, customHotkey)).displayName;
}

/** 判断键盘事件是否精确命中已配置的极简整页翻译快捷键。 */
export function matchesWholePageTranslateHotkey(
    event: KeyboardEvent,
    hotkey: unknown,
    customHotkey: unknown,
): boolean {
    return matchesHotkey(event, parseHotkey(resolveWholePageTranslateHotkey(hotkey, customHotkey)));
}

/** 归一化顶部翻译条的显示时机偏好。 */
export function normalizeWholePageTranslateBarVisibility(value: unknown): WholePageTranslateBarVisibility {
    return typeof value === 'string'
        && (WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY_VALUES as readonly string[]).includes(value)
        ? value as WholePageTranslateBarVisibility
        : DEFAULT_WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY;
}

/** 根据用户偏好与当前页面会话来源判定是否应展示顶部翻译条。 */
export function shouldShowWholePageTranslateBar(
    visibility: WholePageTranslateBarVisibility,
    modeActive: boolean,
    fullPageActive: boolean,
): boolean {
    if (visibility === 'off') return false;
    if (visibility === 'always') return fullPageActive || modeActive;
    return modeActive;
}
