/**
 * @file src/core/hotkey/index.ts
 *
 * 文件职责：解析、匹配并校验 FluentRead 的组合快捷键，是划词、悬浮和其他触发器共享的键盘规则引擎。
 * 主要内容：维护修饰键与普通键目录，输出 ParsedHotkey，处理仅修饰键、macOS Meta 映射、自定义快捷键解析、事件匹配、手势占用、鼠标指针手势识别和冲突诊断。 可核对的公开符号包括 MODIFIER_KEYS、REGULAR_KEYS、POINTER_GESTURE_SHORTCUTS、isPointerGestureShortcut、ParsedHotkey、parseHotkey、matchesHotkey、resolveConfiguredHotkey、matchesModifierOnlyHotkey、matchesConfiguredHotkey。
 * 模块边界：本文件属于 core 领域层，只定义规则、类型与纯转换；不直接读写浏览器存储、不发起网络请求、不挂载 Vue/WXT 入口，持久化、协议调用和界面编排分别由 services、providers 与 features 承担。
 */

/**
 * 快捷键处理工具函数
 */

// 支持的修饰键
export const MODIFIER_KEYS: Record<string, string[]> = {
  ctrl: ['control', 'ctrl'],
  alt: ['alt', 'option'],
  shift: ['shift'],
  meta: ['meta', 'cmd', 'command']
};

/** 悬浮翻译与全文翻译共用的鼠标指针手势标识，不进入键盘组合键解析。 */
export const POINTER_GESTURE_SHORTCUTS = ['DoubleClick', 'LongPress', 'MiddleClick'] as const;
export type PointerGestureShortcut = (typeof POINTER_GESTURE_SHORTCUTS)[number];

/** 判断配置项是否为受支持的鼠标指针手势（双击、长按或滚轮单击）。 */
export function isPointerGestureShortcut(value: unknown): value is PointerGestureShortcut {
  return typeof value === 'string' && (POINTER_GESTURE_SHORTCUTS as readonly string[]).includes(value.trim());
}

// 支持的普通按键
export const REGULAR_KEYS = {
  // 字母
  a: 'a', b: 'b', c: 'c', d: 'd', e: 'e', f: 'f', g: 'g', h: 'h', i: 'i', j: 'j',
  k: 'k', l: 'l', m: 'm', n: 'n', o: 'o', p: 'p', q: 'q', r: 'r', s: 's', t: 't',
  u: 'u', v: 'v', w: 'w', x: 'x', y: 'y', z: 'z',
  // 数字
  '0': '0', '1': '1', '2': '2', '3': '3', '4': '4', '5': '5', '6': '6', '7': '7', '8': '8', '9': '9',
  // 功能键
  f1: 'f1', f2: 'f2', f3: 'f3', f4: 'f4', f5: 'f5', f6: 'f6',
  f7: 'f7', f8: 'f8', f9: 'f9', f10: 'f10', f11: 'f11', f12: 'f12',
  // 特殊键
  space: 'space',
  enter: 'enter',
  escape: 'escape',
  tab: 'tab',
  backspace: 'backspace',
  delete: 'delete',
  insert: 'insert',
  home: 'home',
  end: 'end',
  pageup: 'pageup',
  pagedown: 'pagedown',
  arrowup: 'arrowup',
  arrowdown: 'arrowdown',
  arrowleft: 'arrowleft',
  arrowright: 'arrowright',
  // 符号键
  '`': '`', '~': '~',
  '-': '-', '_': '_',
  '=': '=', '+': '+',
  '[': '[', '{': '{',
  ']': ']', '}': '}',
  '\\': '\\', '|': '|',
  ';': ';', ':': ':',
  "'": "'", '"': '"',
  ',': ',', '<': '<',
  '.': '.', '>': '>',
  '/': '/', '?': '?',
} as const;

// 快捷键解析结果接口
export interface ParsedHotkey {
  modifiers: string[];
  key: string;
  isValid: boolean;
  displayName: string;
  errorMessage?: string;
}

const MODIFIER_ALIAS_TO_KEY: ReadonlyMap<string, string> = new Map(
  Object.entries(MODIFIER_KEYS).flatMap(([modifierKey, aliases]) => aliases.map((alias) => [alias, modifierKey] as const)),
);

const REGULAR_CODE_KEYS: Readonly<Record<string, keyof typeof REGULAR_KEYS>> = {
  backquote: '`',
  minus: '-',
  equal: '=',
  bracketleft: '[',
  bracketright: ']',
  backslash: '\\',
  intlbackslash: '\\',
  semicolon: ';',
  quote: "'",
  comma: ',',
  period: '.',
  slash: '/',
};

function normalizeHotkeyEventCode(code: string | undefined): string {
  const normalizedCode = typeof code === 'string' ? code.toLowerCase() : '';
  if (normalizedCode.startsWith('key')) return normalizedCode.slice(3);
  if (normalizedCode.startsWith('digit')) return normalizedCode.slice(5);
  if (Object.hasOwn(REGULAR_CODE_KEYS, normalizedCode)) return REGULAR_CODE_KEYS[normalizedCode];
  if (Object.prototype.hasOwnProperty.call(REGULAR_KEYS, normalizedCode)) return normalizedCode;
  return '';
}

/**
 * 将键盘事件收敛为录制器与运行时共享的逻辑按键。支持的可打印字符优先使用
 * `event.key`，因此非 QWERTY 布局会执行用户实际录下的字符；当 Option 等
 * 修饰键把字符变成不可配置字形时，则回退到稳定的物理 `code`。
 * 页面事件的字段在运行时可能缺失或不是字符串；这类字段按空串处理，仍可回退有效 code。
 */
export function normalizeHotkeyEventKey(event: Pick<KeyboardEvent, 'key' | 'code'>): string {
  const key = typeof event.key === 'string' ? event.key.toLowerCase() : '';
  if (key === 'control' || key === 'ctrl') return 'ctrl';
  if (key === 'alt' || key === 'option') return 'alt';
  if (key === 'shift') return 'shift';
  if (key === 'meta' || key === 'command') return 'meta';
  if (key === ' ' || key === 'spacebar') return 'space';
  if (key.length === 1) {
    if (Object.prototype.hasOwnProperty.call(REGULAR_KEYS, key)) return key;
    return normalizeHotkeyEventCode(event.code) || key;
  }
  if (key && key !== 'unidentified' && key !== 'dead' && key !== 'process') return key;
  return normalizeHotkeyEventCode(event.code) || key;
}

const PRESSED_NAMED_KEYS: ReadonlySet<string> = new Set([
  'escape', 'enter', 'space', 'tab', 'backspace', 'delete', 'insert',
  'home', 'end', 'pageup', 'pagedown', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright',
]);

/** 修饰键由事件标志维护，CapsLock、AltGraph 等不可配置键不进入组合，避免改变既有匹配范围。 */
function pressedHotkeyEventKey(event: Pick<KeyboardEvent, 'key' | 'code'>): string {
  const key = normalizeHotkeyEventKey(event);
  return key.length === 1 || /^f\d+$/u.test(key) || PRESSED_NAMED_KEYS.has(key) ? key : '';
}

/**
 * 记录按住组合中的非修饰键。页面运行时必须与录制器使用同一逻辑按键，并按物理 code
 * 记住按下时的结果：先松开 Shift 或 Option 会改变同一物理键 keyup 的 event.key。
 */
export function addPressedHotkeyEventKey(
  event: Pick<KeyboardEvent, 'key' | 'code'>,
  pressed: Set<string>,
  keyByCode: Map<string, string>,
): void {
  const key = pressedHotkeyEventKey(event);
  if (!key) return;
  pressed.add(key);
  if (typeof event.code === 'string' && event.code) keyByCode.set(event.code, key);
}

/** 按物理 code 移除按下时记录的逻辑键；缺少记录时退回当前事件的归一化结果。 */
export function deletePressedHotkeyEventKey(
  event: Pick<KeyboardEvent, 'key' | 'code'>,
  pressed: Set<string>,
  keyByCode: Map<string, string>,
): void {
  const code = typeof event.code === 'string' ? event.code : '';
  const key = (code && keyByCode.get(code)) || pressedHotkeyEventKey(event);
  if (code) keyByCode.delete(code);
  if (key) pressed.delete(key);
}

interface CachedHotkeyEntry {
  readonly parsed: ParsedHotkey;
  readonly requiredMask: number;
  readonly specialMatches: readonly string[] | undefined;
  readonly canonical: string;
}

const macHotkeyCache = new Map<string, CachedHotkeyEntry>();
const otherHotkeyCache = new Map<string, CachedHotkeyEntry>();
const MAX_PARSED_HOTKEY_CACHE = 128;

const MAC_PLATFORM_PATTERN = /Mac|iPod|iPhone|iPad/;
const FUNCTION_KEY_PATTERN = /^f\d+$/u;
const SINGLE_LETTER_PATTERN = /^[a-z]$/;
let cachedPlatform: string | undefined;
let cachedIsMac = false;

function isMacPlatform(): boolean {
  const platform = typeof navigator !== 'undefined' ? navigator.platform : '';
  if (platform !== cachedPlatform) {
    cachedPlatform = platform;
    cachedIsMac = MAC_PLATFORM_PATTERN.test(platform);
  }
  return cachedIsMac;
}

function cloneParsedHotkey(parsed: ParsedHotkey): ParsedHotkey {
  return {...parsed, modifiers: [...parsed.modifiers]};
}

const CANONICAL_MODIFIER_ORDER: ReadonlyArray<readonly [string, string]> = [
  ['ctrl', 'Ctrl'],
  ['alt', 'Alt'],
  ['shift', 'Shift'],
];

function buildCanonicalHotkey(parsed: ParsedHotkey): string {
  if (!parsed.isValid) return '';
  const orderedModifiers: string[] = [];
  for (const [modifier, label] of CANONICAL_MODIFIER_ORDER) {
    if (parsed.modifiers.includes(modifier)) orderedModifiers.push(label);
  }
  const key = FUNCTION_KEY_PATTERN.test(parsed.key)
    ? parsed.key.toUpperCase()
    : parsed.key.length === 1
      ? parsed.key.toUpperCase()
      : `${parsed.key.charAt(0).toUpperCase()}${parsed.key.slice(1)}`;
  return orderedModifiers.length > 0 ? `${orderedModifiers.join('+')}+${key}` : key;
}

function getCachedHotkeyEntry(hotkeyString: string, isMac: boolean): CachedHotkeyEntry {
  const cache = isMac ? macHotkeyCache : otherHotkeyCache;
  const cached = cache.get(hotkeyString);
  if (cached) return cached;

  const parsed = parseNonEmptyHotkey(hotkeyString, isMac);
  let requiredMask = 0;
  if (parsed.isValid) {
    for (const modifier of parsed.modifiers) requiredMask |= HOTKEY_MODIFIER_BITS[modifier];
  }
  const entry: CachedHotkeyEntry = {
    parsed,
    requiredMask,
    specialMatches: parsed.isValid && Object.hasOwn(HOTKEY_SPECIAL_KEY_MAPPINGS, parsed.key)
      ? HOTKEY_SPECIAL_KEY_MAPPINGS[parsed.key]
      : undefined,
    canonical: buildCanonicalHotkey(parsed),
  };
  if (cache.size >= MAX_PARSED_HOTKEY_CACHE) cache.clear();
  cache.set(hotkeyString, entry);
  return entry;
}

/**
 * 解析快捷键字符串
 * @param hotkeyString 快捷键字符串，如 "Ctrl+Alt+T"
 * @returns 解析结果
 */
export function parseHotkey(hotkeyString: string): ParsedHotkey {
  if (!hotkeyString || hotkeyString.trim() === '') {
    return {
      modifiers: [],
      key: '',
      isValid: false,
      displayName: '',
      errorMessage: '快捷键不能为空'
    };
  }
  return cloneParsedHotkey(getCachedHotkeyEntry(hotkeyString, isMacPlatform()).parsed);
}

function parseNonEmptyHotkey(hotkeyString: string, isMac: boolean): ParsedHotkey {
  const parts = hotkeyString.toLowerCase().split('+').map(part => part.trim());
  // 录制器用 join('+') 保存组合；普通键本身为 '+' 时，尾部两个空段代表该键。
  if (parts.length >= 2 && parts.at(-1) === '' && parts.at(-2) === '') {
    parts.splice(-2, 2, '+');
  }

  const modifiers: string[] = [];
  let key = '';

  // 检查每个部分
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];

    if (i === parts.length - 1) {
      // 最后一个部分应该是普通按键
      if (Object.hasOwn(REGULAR_KEYS, part)) {
        key = part;
      } else {
        return {
          modifiers,
          key: part,
          isValid: false,
          displayName: '',
          errorMessage: `不支持的按键: ${part}`
        };
      }
    } else {
      // 前面的部分应该是修饰键
      const modifierKey = MODIFIER_ALIAS_TO_KEY.get(part);
      if (modifierKey) {
        if (!modifiers.includes(modifierKey)) {
          modifiers.push(modifierKey);
        }
      } else {
        return {
          modifiers,
          key,
          isValid: false,
          displayName: '',
          errorMessage: `不支持的修饰键: ${part}`
        };
      }
    }
  }

  // 验证至少有一个修饰键（避免占用单个字母键）
  if (modifiers.length === 0 && SINGLE_LETTER_PATTERN.test(key)) {
    return {
      modifiers,
      key,
      isValid: false,
      displayName: '',
      errorMessage: '单个字母键需要与修饰键组合使用'
    };
  }

  // 禁用包含 CMD/Meta 键的快捷键组合
  if (modifiers.includes('meta')) {
    return {
      modifiers,
      key,
      isValid: false,
      displayName: '',
      errorMessage: 'CMD 键已被禁用，请使用其他修饰键组合'
    };
  }

  // 生成显示名称
  const displayName = generateDisplayName(modifiers, key, isMac);

  return {
    modifiers,
    key,
    isValid: true,
    displayName,
  };
}

const MAC_MODIFIER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  ctrl: 'Control',
  alt: 'Option',
  shift: 'Shift',
  meta: 'Cmd',
};

const OTHER_MODIFIER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  ctrl: 'Ctrl',
  alt: 'Alt',
  shift: 'Shift',
  meta: 'Win',
};

/**
 * 生成快捷键显示名称
 * @param modifiers 修饰键数组
 * @param key 普通按键
 * @returns 显示名称
 */
function generateDisplayName(modifiers: string[], key: string, isMac: boolean): string {
  const modifierDisplayNames = isMac ? MAC_MODIFIER_DISPLAY_NAMES : OTHER_MODIFIER_DISPLAY_NAMES;
  const keyDisplayName = key.charAt(0).toUpperCase() + key.slice(1);
  const modifierNames = modifiers.map(mod => modifierDisplayNames[mod]);

  return [...modifierNames, keyDisplayName].join('+');
}

/**
 * 把可用快捷键收敛为与平台无关的稳定字符串，便于持久化、去重和跨设备导入。
 * Option 等别名统一保存为 Alt，修饰键顺序固定为 Ctrl → Alt → Shift。
 */
export function canonicalizeHotkey(hotkeyString: string): string {
  if (!hotkeyString || hotkeyString.trim() === '') return '';
  return getCachedHotkeyEntry(hotkeyString, false).canonical;
}

const HOTKEY_MODIFIER_BITS: Readonly<Record<string, number>> = Object.assign(Object.create(null), {
  ctrl: 1,
  alt: 2,
  shift: 4,
  meta: 8,
});

const HOTKEY_CTRL_ALT_MASK = 3;

const HOTKEY_SPECIAL_KEY_MAPPINGS: Readonly<Record<string, readonly string[]>> = {
  space: [' ', 'space'],
  enter: ['enter', 'return'],
  escape: ['escape', 'esc'],
  backspace: ['backspace'],
  delete: ['delete', 'del'],
  tab: ['tab'],
  arrowup: ['arrowup', 'up'],
  arrowdown: ['arrowdown', 'down'],
  arrowleft: ['arrowleft', 'left'],
  arrowright: ['arrowright', 'right'],
};

function matchesHotkeyParts(
  event: KeyboardEvent,
  requiredMask: number,
  key: string,
  specialMatches: readonly string[] | undefined,
): boolean {
  const actualMask =
    (event.ctrlKey ? 1 : 0)
    | (event.altKey ? 2 : 0)
    | (event.shiftKey ? 4 : 0)
    | (event.metaKey ? 8 : 0);

  // 修饰键必须完全匹配
  if (requiredMask !== actualMask) return false;

  // 欧洲键盘布局的 AltGr 在浏览器中会同时置位 ctrlKey 与 altKey，避免误判为 Ctrl+Alt 组合键。
  if (
    (requiredMask & HOTKEY_CTRL_ALT_MASK) === HOTKEY_CTRL_ALT_MASK
    && typeof event.getModifierState === 'function'
    && event.getModifierState('AltGraph')
  ) {
    return false;
  }

  // 检查普通按键
  const eventKey = normalizeHotkeyEventKey(event);
  return specialMatches ? specialMatches.includes(eventKey) : eventKey === key;
}

/**
 * 检查事件是否匹配指定的快捷键
 * @param event 键盘事件
 * @param parsedHotkey 解析后的快捷键
 * @returns 是否匹配
 */
export function matchesHotkey(event: KeyboardEvent, parsedHotkey: ParsedHotkey): boolean {
  if (!parsedHotkey.isValid) return false;

  // 检查修饰键（4-bit 位掩码避免每次按键分配集合）
  let requiredMask = 0;
  for (const modifier of parsedHotkey.modifiers) {
    const bit = HOTKEY_MODIFIER_BITS[modifier];
    if (!bit) return false;
    requiredMask |= bit;
  }
  const specialMatches = Object.hasOwn(HOTKEY_SPECIAL_KEY_MAPPINGS, parsedHotkey.key)
    ? HOTKEY_SPECIAL_KEY_MAPPINGS[parsedHotkey.key]
    : undefined;
  return matchesHotkeyParts(event, requiredMask, parsedHotkey.key, specialMatches);
}

type HotkeyModifierState = Pick<KeyboardEvent, 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'> & {
  key?: string;
};

const modifierOnlyHotkeys: Readonly<Record<string, { eventKey: string; bit: number }>> = {
  Control: { eventKey: 'control', bit: 1 },
  Alt: { eventKey: 'alt', bit: 2 },
  Shift: { eventKey: 'shift', bit: 4 },
};

/** 将预设或自定义配置解析为 runtime 使用的快捷键字符串。 */
export function resolveConfiguredHotkey(configuredHotkey: string | undefined, customHotkey: string | undefined): string {
  const configured = typeof configuredHotkey === 'string' ? configuredHotkey.trim() : '';
  if (configured === 'custom') return typeof customHotkey === 'string' ? customHotkey.trim() : '';
  return configured;
}

/** 匹配仅含 Ctrl/Alt/Shift、用作划词修饰键的快捷键。 */
export function matchesModifierOnlyHotkey(event: HotkeyModifierState, hotkey: string): boolean {
  const definition = Object.hasOwn(modifierOnlyHotkeys, hotkey) ? modifierOnlyHotkeys[hotkey] : undefined;
  if (!definition || typeof event.key !== 'string' || event.key.toLowerCase() !== definition.eventKey) return false;

  const actualMask =
    (event.ctrlKey ? 1 : 0)
    | (event.altKey ? 2 : 0)
    | (event.shiftKey ? 4 : 0)
    | (event.metaKey ? 8 : 0);
  return actualMask === definition.bit;
}

/** 匹配划词快捷键，包括预设的纯修饰键和自定义组合键。 */
export function matchesConfiguredHotkey(event: KeyboardEvent, configuredHotkey: string | undefined, customHotkey = ''): boolean {
  const resolvedHotkey = resolveConfiguredHotkey(configuredHotkey, customHotkey);
  if (!resolvedHotkey || resolvedHotkey === 'none') return false;
  if (Object.hasOwn(modifierOnlyHotkeys, resolvedHotkey)) {
    return matchesModifierOnlyHotkey(event, resolvedHotkey);
  }
  const entry = getCachedHotkeyEntry(resolvedHotkey, false);
  return entry.parsed.isValid && matchesHotkeyParts(event, entry.requiredMask, entry.parsed.key, entry.specialMatches);
}

/**
 * 仅在低成本按键匹配成功后占用已配置的快捷键。延迟执行的候选检查可能读取选区布局并
 * 检测语言，因此无关的键盘输入绝不能触发该检查。
 */
export function shouldClaimConfiguredHotkey(
  event: KeyboardEvent,
  configuredHotkey: string | undefined,
  customHotkey: string,
  hasCandidate: () => boolean,
): boolean {
  return matchesConfiguredHotkey(event, configuredHotkey, customHotkey) && hasCandidate();
}

const COMMON_HOTKEY_CONFLICTS: ReadonlyMap<string, ReadonlyMap<number, string>> = (() => {
  const byKey = new Map<string, Map<number, string>>();
  const entries = [
    // Windows/Linux 系统快捷键
    [['ctrl'], 'c', '复制'],
    [['ctrl'], 'v', '粘贴'],
    [['ctrl'], 'x', '剪切'],
    [['ctrl'], 'z', '撤销'],
    [['ctrl'], 'y', '重做'],
    [['ctrl'], 'a', '全选'],
    [['ctrl'], 's', '保存'],
    [['ctrl'], 'o', '打开'],
    [['ctrl'], 'n', '新建'],
    [['ctrl'], 'w', '关闭标签页'],
    [['ctrl'], 't', '新建标签页'],
    [['ctrl'], 'r', '刷新页面'],
    [['ctrl'], 'f', '查找'],
    [['ctrl'], 'h', '历史记录'],
    [['ctrl'], 'd', '添加书签'],
    [['alt'], 'f4', '关闭程序'],
    [['ctrl', 'shift'], 't', '重新打开关闭的标签页'],
    [['ctrl', 'shift'], 'n', '无痕模式'],
    [['ctrl', 'shift'], 'delete', '清除浏览数据'],
    // macOS 系统快捷键
    [['meta'], 'c', '复制'],
    [['meta'], 'v', '粘贴'],
    [['meta'], 'x', '剪切'],
    [['meta'], 'z', '撤销'],
    [['meta'], 'a', '全选'],
    [['meta'], 's', '保存'],
    [['meta'], 'o', '打开'],
    [['meta'], 'n', '新建'],
    [['meta'], 'w', '关闭标签页'],
    [['meta'], 't', '新建标签页'],
    [['meta'], 'r', '刷新页面'],
    [['meta'], 'f', '查找'],
    [['meta'], 'q', '退出程序'],
    [['meta'], 'space', 'Spotlight搜索'],
  ] as const;
  for (const [mods, key, desc] of entries) {
    let mask = 0;
    for (const mod of mods) mask |= HOTKEY_MODIFIER_BITS[mod];
    const sig = (mods.length << 4) | mask;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = new Map<number, string>();
      byKey.set(key, bucket);
    }
    bucket.set(sig, desc);
  }
  return byKey;
})();

/**
 * 验证快捷键是否与系统快捷键冲突
 * @param parsedHotkey 解析后的快捷键
 * @returns 冲突信息
 */
export function validateHotkeyConflicts(parsedHotkey: ParsedHotkey): {
  hasConflict: boolean;
  conflictDescription?: string
} {
  if (!parsedHotkey.isValid) {
    return { hasConflict: false };
  }

  const keyBucket = COMMON_HOTKEY_CONFLICTS.get(parsedHotkey.key);
  if (!keyBucket) {
    return { hasConflict: false };
  }
  let mask = 0;
  for (const mod of parsedHotkey.modifiers) mask |= HOTKEY_MODIFIER_BITS[mod];
  const conflictDesc = keyBucket.get((parsedHotkey.modifiers.length << 4) | mask);
  if (conflictDesc) {
    return {
      hasConflict: true,
      conflictDescription: `与系统快捷键冲突: ${conflictDesc}`,
    };
  }

  return { hasConflict: false };
}
