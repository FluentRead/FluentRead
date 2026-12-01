/**
 * @file src/core/config/interfaceSkinRandom.ts
 * 文件职责：提供 Popup 界面皮肤的每日确定性轮换与每次随机挑选纯算法引擎，确保连续不重复且跨页面无需 IPC 即可同日一致。
 * 主要内容：实现本地日历日期键格式化、抗夏令时偏移的本地日序计算、基于 Mulberry32 与 Fisher-Yates 的周期全覆盖洗牌及跨周期首尾防重交换、安全边界下的每次随机选肤，以及按切换方式统一解析皮肤的入口函数。
 * 模块边界：无浏览器存储、无 DOM 操作、无全局可变状态；运行期会话记忆与本地存储防重复由 src/ui/interfaceAppearance.ts 负责。
 */

import {
  interfaceSkinOptions,
  normalizeInterfaceSkin,
  normalizeInterfaceSkinMode,
  type InterfaceSkin,
} from './interfaceAppearance'

const MS_PER_DAY = 86_400_000

export const ALL_INTERFACE_SKIN_IDS: readonly InterfaceSkin[] = interfaceSkinOptions.map((item) => item.value)

export interface ResolveInterfaceSkinOptions {
  interfaceSkin: unknown
  interfaceSkinMode: unknown
  date?: Date
  lastSkin?: InterfaceSkin | null
  random?: () => number
  pool?: readonly InterfaceSkin[]
}

function resolveValidDate(date: Date): Date {
  return Number.isNaN(date.getTime()) ? new Date(0) : date
}

function normalizeSkinPool(pool: readonly InterfaceSkin[]): InterfaceSkin[] {
  const unique: InterfaceSkin[] = []
  const seen = new Set<InterfaceSkin>()
  for (const item of pool) {
    const normalized = normalizeInterfaceSkin(item)
    if (!seen.has(normalized)) {
      seen.add(normalized)
      unique.push(normalized)
    }
  }
  return unique
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function buildRawDailyCycleOrder(cycleIndex: number, skins: readonly InterfaceSkin[]): InterfaceSkin[] {
  const order = [...skins]
  const seed = (Math.imul(cycleIndex | 0, 0x9e3779b1) ^ 0x85ebca6b) >>> 0
  const nextRandom = createMulberry32(seed)
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(nextRandom() * (i + 1))
    const current = order[i]
    order[i] = order[j]
    order[j] = current
  }
  return order
}

/** 按本地时区返回 `YYYY-MM-DD` 日历日期键，供每日随机启动缓存核对。 */
export function formatLocalDateKey(date: Date = new Date()): string {
  const safeDate = resolveValidDate(date)
  const year = String(safeDate.getFullYear()).padStart(4, '0')
  const month = String(safeDate.getMonth() + 1).padStart(2, '0')
  const day = String(safeDate.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** 按本地日历年月日计算连续整数日序，不受夏令时 23/25 小时切换影响。 */
export function getLocalDayIndex(date: Date = new Date()): number {
  const safeDate = resolveValidDate(date)
  return Math.floor(Date.UTC(safeDate.getFullYear(), safeDate.getMonth(), safeDate.getDate()) / MS_PER_DAY)
}

/**
 * 解析当日随机皮肤：按周期对皮肤池执行确定性洗牌，每个周期遍历全部皮肤一次，
 * 并在跨周期交界处通过首二位交换避免连续两天重复；同日内 Popup/Options/Sidepanel 结果完全一致。
 */
export function resolveDailyRandomInterfaceSkin(
  date: Date = new Date(),
  pool: readonly InterfaceSkin[] = ALL_INTERFACE_SKIN_IDS,
): InterfaceSkin {
  const skins = normalizeSkinPool(pool)
  if (skins.length === 0) return 'default'
  if (skins.length === 1) return skins[0]

  const dayIndex = getLocalDayIndex(date)
  const size = skins.length
  const dayInCycle = ((dayIndex % size) + size) % size
  if (size === 2) return skins[dayInCycle]

  const cycleIndex = Math.floor(dayIndex / size)
  const order = buildRawDailyCycleOrder(cycleIndex, skins)
  const previousLast = buildRawDailyCycleOrder(cycleIndex - 1, skins)[size - 1]
  if (order[0] === previousLast) {
    const first = order[0]
    order[0] = order[1]
    order[1] = first
  }
  return order[dayInCycle]
}

/** 挑选下一次随机皮肤；皮肤池超过 1 项时保证不与 `lastSkin` 重复，并兜底异常随机值。 */
export function pickNextRandomInterfaceSkin(
  lastSkin?: InterfaceSkin | null,
  random: () => number = Math.random,
  pool: readonly InterfaceSkin[] = ALL_INTERFACE_SKIN_IDS,
): InterfaceSkin {
  const skins = normalizeSkinPool(pool)
  if (skins.length === 0) return 'default'
  if (skins.length === 1) return skins[0]

  const candidates = lastSkin && skins.includes(lastSkin)
    ? skins.filter((skin) => skin !== lastSkin)
    : skins

  let raw = 0
  try {
    raw = random()
  } catch {
    raw = 0
  }
  const clamped = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 1 - Number.EPSILON) : 0
  const index = Math.floor(clamped * candidates.length)
  return candidates[index]
}

/** 按皮肤切换方式统一解析当前生效皮肤，固定模式下规范化配置皮肤。 */
export function resolveInterfaceSkinForMode(options: ResolveInterfaceSkinOptions): InterfaceSkin {
  const mode = normalizeInterfaceSkinMode(options.interfaceSkinMode)
  if (mode === 'random-daily') {
    return resolveDailyRandomInterfaceSkin(options.date, options.pool)
  }
  if (mode === 'random-each') {
    return pickNextRandomInterfaceSkin(options.lastSkin, options.random, options.pool)
  }
  return normalizeInterfaceSkin(options.interfaceSkin)
}
