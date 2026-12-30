/**
 * @file src/features/settings/model/optionsCommandPalette.ts
 * 文件职责：为 Options 设置中心命令面板（cmdk 风格）提供纯函数化的查询评分、分组编排、匹配片段高亮与最近使用记录持久化工具。
 * 主要内容：定义面板项与分组契约（recent / quick-actions / settings），复用 searchScoring 进行多词模糊评分与稳定排序，提供转义安全的 highlightPaletteSegments 高亮切分、带上限去重的最近使用数组操作及 try/catch 安全存储读写，并提供忽略输入法组合与快捷键录制态的快捷唤起判定。
 * 模块边界：仅包含无 DOM 副作用的纯数据逻辑与显式传入 storage 端口的安全封装，不持有 Vue 响应式状态、不访问浏览器扩展权限或全局配置存储。
 */

import {
  normalizeSearchQuery,
  scoreSearchFields,
  tokenizeSearchQuery,
} from './searchScoring';

export type OptionsPaletteGroupId = 'recent' | 'quick-actions' | 'settings';

export interface OptionsPaletteItem {
  readonly id: string;
  readonly group: OptionsPaletteGroupId;
  readonly label: string;
  readonly description?: string;
  readonly keywords?: string;
  readonly shortcut?: string;
  readonly badge?: string;
  readonly sectionId?: string;
  readonly panelId?: string;
  readonly targetId?: string;
  readonly actionId?: string;
}

export interface OptionsPaletteGroup {
  readonly id: OptionsPaletteGroupId;
  readonly items: OptionsPaletteItem[];
}

export interface HighlightSegment {
  readonly text: string;
  readonly matched: boolean;
}

export interface PaletteStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const OPTIONS_PALETTE_RECENT_KEY = 'fluentread:options-palette-recent';
export const OPTIONS_PALETTE_MAX_RECENT = 6;
export const OPTIONS_PALETTE_GROUP_ORDER: readonly OptionsPaletteGroupId[] = [
  'recent',
  'quick-actions',
  'settings',
];

const HOTKEY_RECORDING_SELECTOR =
  '[data-hotkey-recording="true"], [data-recording="true"], .hotkey-recording, .shortcut-recording';

function normalizeUniqueIds(values: readonly unknown[], limit: number): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= limit) break;
  }
  return result;
}

/** 将新选中的命令 ID 置顶、去重并裁剪到指定数量上限。 */
export function pushRecentPaletteId(
  recentIds: readonly string[],
  id: string,
  limit = OPTIONS_PALETTE_MAX_RECENT,
): string[] {
  const maxItems = Math.max(0, limit);
  if (maxItems === 0) return [];
  return normalizeUniqueIds([id, ...recentIds], maxItems);
}

/** 安全读取最近使用的命令 ID 列表；存储不可用或数据损坏时返回空数组。 */
export function readRecentPaletteIds(
  storage?: Pick<PaletteStorageLike, 'getItem'> | null,
  key = OPTIONS_PALETTE_RECENT_KEY,
  limit = OPTIONS_PALETTE_MAX_RECENT,
): string[] {
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!target) return [];
  try {
    const raw = target.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return normalizeUniqueIds(parsed, Math.max(0, limit));
  } catch {
    return [];
  }
}

/** 安全写入最近使用的命令 ID 列表；隐私模式或配额受限时静默忽略。 */
export function writeRecentPaletteIds(
  ids: readonly string[],
  storage?: Pick<PaletteStorageLike, 'setItem'> | null,
  key = OPTIONS_PALETTE_RECENT_KEY,
  limit = OPTIONS_PALETTE_MAX_RECENT,
): void {
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!target) return;
  try {
    const sanitized = normalizeUniqueIds(ids, Math.max(0, limit));
    target.setItem(key, JSON.stringify(sanitized));
  } catch {
    // Storage may be blocked or full; keep palette interaction usable in memory.
  }
}

/** 记录一条新使用的命令 ID 并返回持久化后的最近列表。 */
export function recordRecentPaletteId(
  id: string,
  storage?: PaletteStorageLike | null,
  limit = OPTIONS_PALETTE_MAX_RECENT,
  key = OPTIONS_PALETTE_RECENT_KEY,
): string[] {
  const next = pushRecentPaletteId(readRecentPaletteIds(storage, key, limit), id, limit);
  writeRecentPaletteIds(next, storage, key, limit);
  return next;
}

/**
 * 构建命令面板分组结果：
 * - 空查询按 recent -> quick-actions -> settings 顺序展示；
 * - 非空查询复用 searchScoring 多词评分排序，并按组别归类隐藏空组。
 */
export function buildOptionsPaletteGroups(
  items: readonly OptionsPaletteItem[],
  query: string,
  recentIds: readonly string[] = [],
  recentLimit = OPTIONS_PALETTE_MAX_RECENT,
): OptionsPaletteGroup[] {
  const normalizedQuery = normalizeSearchQuery(query);
  if (!normalizedQuery) {
    const byId = new Map<string, OptionsPaletteItem>();
    for (const item of items) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
    const recentItems: OptionsPaletteItem[] = [];
    for (const id of normalizeUniqueIds(recentIds, Math.max(0, recentLimit))) {
      const matched = byId.get(id);
      if (matched) recentItems.push(matched);
    }
    const grouped: Record<OptionsPaletteGroupId, OptionsPaletteItem[]> = {
      recent: recentItems,
      'quick-actions': [],
      settings: [],
    };
    for (const item of items) {
      if (item.group === 'quick-actions') {
        grouped['quick-actions'].push(item);
      } else if (item.group === 'settings') {
        grouped.settings.push(item);
      }
    }
    return OPTIONS_PALETTE_GROUP_ORDER
      .map((id) => ({ id, items: grouped[id] }))
      .filter((group) => group.items.length > 0);
  }

  const tokens = tokenizeSearchQuery(normalizedQuery);
  const scored: Array<{ item: OptionsPaletteItem; score: number; index: number }> = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const score = scoreSearchFields(tokens, [
      { text: item.label, weight: 48 },
      { text: item.keywords ?? '', weight: 30 },
      { text: item.description ?? '', weight: 26 },
    ]);
    if (score > 0) {
      scored.push({ item, score, index: i });
    }
  }
  scored.sort((left, right) => right.score - left.score || left.index - right.index);

  const grouped: Record<OptionsPaletteGroupId, OptionsPaletteItem[]> = {
    recent: [],
    'quick-actions': [],
    settings: [],
  };
  for (const entry of scored) {
    grouped[entry.item.group].push(entry.item);
  }

  return OPTIONS_PALETTE_GROUP_ORDER
    .map((id) => ({ id, items: grouped[id] }))
    .filter((group) => group.items.length > 0);
}

/** 将文本按查询词拆分为连续的高亮/普通片段，安全处理大小写与特殊正则字符。 */
export function highlightPaletteSegments(text: string, query: string): HighlightSegment[] {
  if (!text) return [];
  const normalizedQuery = normalizeSearchQuery(query);
  if (!normalizedQuery) return [{ text, matched: false }];

  const tokens = [...new Set(normalizedQuery.split(/\s+/u).filter(Boolean))];
  const lowerText = text.toLocaleLowerCase();
  const ranges: Array<[number, number]> = [];
  for (const token of tokens) {
    let cursor = 0;
    while (cursor < lowerText.length) {
      const found = lowerText.indexOf(token, cursor);
      if (found < 0) break;
      const end = Math.min(text.length, found + token.length);
      ranges.push([found, end]);
      cursor = found + token.length;
    }
  }

  if (ranges.length === 0) return [{ text, matched: false }];

  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [ranges[0]!];
  for (let i = 1; i < ranges.length; i += 1) {
    const [start, end] = ranges[i]!;
    const last = merged[merged.length - 1]!;
    if (start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }

  const segments: HighlightSegment[] = [];
  let position = 0;
  for (const [start, end] of merged) {
    if (start > position) {
      segments.push({ text: text.slice(position, start), matched: false });
    }
    segments.push({ text: text.slice(start, end), matched: true });
    position = end;
  }
  if (position < text.length) {
    segments.push({ text: text.slice(position), matched: false });
  }
  return segments;
}

/** 判定全局 Meta+K / Ctrl+K 快捷键是否应被忽略（IME 组合或快捷键录制中）。 */
export function shouldIgnorePaletteShortcut(event: KeyboardEvent): boolean {
  if (event.isComposing) return true;
  if (event.key.toLowerCase() !== 'k') return true;
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return true;
  const target = event.target;
  if (target && typeof (target as Element).closest === 'function') {
    if ((target as Element).closest(HOTKEY_RECORDING_SELECTOR)) return true;
  }
  return false;
}
