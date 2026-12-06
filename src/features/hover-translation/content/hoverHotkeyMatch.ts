/**
 * @file src/features/hover-translation/content/hoverHotkeyMatch.ts
 * 文件职责：定义悬浮翻译内容手势模块的配置、常量、依赖接口与按键集合解析/修饰键回退匹配纯函数。
 * 主要内容：导出 HoverTranslationContentConfig、HoverTranslationGestureConstants、HoverTranslationInvocation、HoverTranslationContentDependencies、HoverTranslationScreenState，以及 normalizeHoverHotkeyParts、matchesPressedHotkeyParts、matchesMouseEventModifiers、addPressedKey 与 removeReleasedKey。
 * 模块边界：仅包含无副作用的按键解析、平台修饰键归一化与类型契约，不持有定时器、状态机或 DOM 事件监听；由 hoverGestureController.ts 与 content/index.ts 复用。
 */
import {addPressedHotkeyEventKey, deletePressedHotkeyEventKey, parseHotkey} from '@/src/core/hotkey';

export interface HoverTranslationContentConfig {
    on?: boolean;
    hotkey?: string;
    customHotkey?: string;
    mouseHoverTranslationDelay?: number;
}

export interface HoverTranslationGestureConstants {
    TwoFinger: string;
    ThreeFinger: string;
    FourFinger: string;
    DoubleClick: string;
    LongPress: string;
    MiddleClick: string;
    DoubleClickScreen: string;
    TripleClickScreen: string;
}

export interface HoverTranslationInvocation {
    delayMs?: number;
    continuous?: boolean;
    inputSource?: 'mouse-shortcut';
}

export interface HoverTranslationContentDependencies {
    config: HoverTranslationContentConfig;
    constants: HoverTranslationGestureConstants;
    document: Document;
    window: Window;
    navigator: Navigator;
    isSiteDisabled: () => boolean;
    getCenterPoint: (touches: TouchList, requiredTouches: number) => { x: number; y: number } | null | undefined;
    handleTranslation: (
        mouseX: number,
        mouseY: number,
        invocation?: HoverTranslationInvocation,
    ) => void;
    cancelPendingHoverTranslation: () => void;
    noteBilingualHostGesture: () => void;
    hasActiveSelectionTranslationCandidate: () => boolean;
    getConfiguredSelectionHotkey: () => string;
    getCustomSelectionHotkey: () => string | undefined;
    matchesSelectionTranslatorShortcut: (event: KeyboardEvent) => boolean;
    shouldReserveSelectionShortcut: (event: KeyboardEvent) => boolean;
    shouldAllowModifierPropagation?: (event: KeyboardEvent) => boolean;
    subscribeConfig?: (listener: () => void) => () => void;
}

export interface HoverTranslationScreenState {
    mouseX: number;
    mouseY: number;
    pointerKnown: boolean;
    hotkeyPressed: boolean;
    otherKeyPressed: boolean;
    hasSlideTranslation: boolean;
    gestureHotkey: string;
    gestureSharedWithSelection: boolean;
}

const PURE_MODIFIER_KEYS = new Set(['control', 'alt', 'shift', 'meta']);

export function normalizeHoverHotkeyParts(hotkeyString: string | undefined): string[] {
    if (!hotkeyString || hotkeyString === 'none') return [];

    // 普通键使用录制器共用的解析器，保证字面量「+」等合法自定义键不会被分隔符吞掉。
    const parsed = parseHotkey(hotkeyString);
    if (parsed.isValid) return [...parsed.modifiers.map(key => key === 'ctrl' ? 'control' : key), parsed.key];

    return hotkeyString.split('+')
        .map(key => {
            const value = key.trim().toLowerCase();
            if (value === 'ctrl') return 'control';
            if (value === 'option') return 'alt';
            return value;
        })
        .filter(Boolean);
}

function isPureModifierHotkey(hotkeyParts: readonly string[]): boolean {
    return hotkeyParts.length > 0 && hotkeyParts.every(key => PURE_MODIFIER_KEYS.has(key));
}

export function matchesPressedHotkeyParts(
    hotkeyParts: readonly string[],
    pressed: ReadonlySet<string>,
): boolean {
    return hotkeyParts.length > 0
        && hotkeyParts.every(key => pressed.has(key))
        && hotkeyParts.length === pressed.size;
}

export function matchesMouseEventModifiers(
    event: Pick<MouseEvent, 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>,
    hotkeyParts: readonly string[],
    isMac: boolean,
): boolean {
    if (!isPureModifierHotkey(hotkeyParts)) return false;
    const active = new Set<string>();
    if (event.altKey) active.add('alt');
    if (event.ctrlKey || (event.metaKey && !isMac)) active.add('control');
    if (event.metaKey && isMac) active.add('meta');
    if (event.shiftKey) active.add('shift');
    return matchesPressedHotkeyParts(hotkeyParts, active);
}

export function addPressedKey(
    event: KeyboardEvent,
    pressed: Set<string>,
    keyByCode: Map<string, string>,
    isMac: boolean,
): void {
    if (event.altKey) pressed.add('alt'); else pressed.delete('alt');
    if (event.ctrlKey || (event.metaKey && !isMac)) pressed.add('control'); else pressed.delete('control');
    if (event.shiftKey) pressed.add('shift'); else pressed.delete('shift');
    addPressedHotkeyEventKey(event, pressed, keyByCode);
}

export function removeReleasedKey(
    event: KeyboardEvent,
    pressed: Set<string>,
    keyByCode: Map<string, string>,
    isMac: boolean,
): void {
    deletePressedHotkeyEventKey(event, pressed, keyByCode);
    if (!event.altKey) pressed.delete('alt');
    if (!event.ctrlKey && (isMac || !event.metaKey)) pressed.delete('control');
    if (!event.shiftKey) pressed.delete('shift');
}
