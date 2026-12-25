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
    /** 按下纯修饰键热键（Control/Alt/Shift）时无需移动鼠标即在缓存指针位置触发一次悬浮翻译。 */
    scanWithoutMouseMove?: boolean;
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
    /** 按下纯修饰键热键且未在编辑区/无活动选区时，在最近缓存的 pointermove 坐标立即触发即时取词/悬停查询。 */
    onHoverModifierLookup?: (mouseX: number, mouseY: number, target: EventTarget | null) => void;
    subscribeConfig?: (listener: () => void) => () => void;
}

export interface HoverTranslationScreenState {
    mouseX: number;
    mouseY: number;
    pointerKnown: boolean;
    lastPointerTarget: EventTarget | null;
    hotkeyPressed: boolean;
    otherKeyPressed: boolean;
    hasSlideTranslation: boolean;
    gestureHotkey: string;
    gestureSharedWithSelection: boolean;
}

const MODIFIER_MASK_MAP: Readonly<Record<string, number>> = {
    alt: 1,
    control: 2,
    meta: 4,
    shift: 8,
};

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

export function computePureModifierMask(hotkeyParts: readonly string[]): number {
    let mask = 0;
    for (let i = 0; i < hotkeyParts.length; i += 1) {
        const bit = MODIFIER_MASK_MAP[hotkeyParts[i]!];
        if (!bit) return 0;
        mask |= bit;
    }
    return mask;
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
    pureModifierMask: number,
    isMac: boolean,
): boolean {
    if (pureModifierMask === 0) return false;
    const activeMask = (event.altKey ? 1 : 0)
        | (event.ctrlKey || (event.metaKey && !isMac) ? 2 : 0)
        | (event.metaKey && isMac ? 4 : 0)
        | (event.shiftKey ? 8 : 0);
    return activeMask === pureModifierMask;
}

export function addPressedKey(
    event: KeyboardEvent,
    pressed: Set<string>,
    keyByCode: Map<string, string>,
    isMac: boolean,
): void {
    if (event.altKey) pressed.add('alt'); else pressed.delete('alt');
    if (event.ctrlKey || (event.metaKey && !isMac)) pressed.add('control'); else pressed.delete('control');
    if (event.metaKey && isMac) pressed.add('meta'); else pressed.delete('meta');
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
    if (!event.metaKey || !isMac) pressed.delete('meta');
    if (!event.shiftKey) pressed.delete('shift');
}
