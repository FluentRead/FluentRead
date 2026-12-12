/**
 * @file src/core/stats/timeBuckets.ts
 * 文件职责：为翻译统计与模型用量提供统一的本地时间分桶、范围起止计算和 DST 安全的时间轴生成算法。
 * 主要内容：提供本地零点与日期偏移、YYYYMMDD 日桶键、以本地零点对齐的分钟级小时桶键、今日/7天/30天范围起点与保留截止计算，以及按小时与按日的时间轴槽位构造。
 * 模块边界：本文件位于核心纯算法层，只依赖标准 Date 数学运算，不访问浏览器存储、IndexedDB、Vue 或任何业务服务。
 */

export type StatsRange = 'today' | '7d' | '30d';

export const STATS_RANGES: readonly StatsRange[] = ['today', '7d', '30d'];
export const HOUR_MS = 60 * 60 * 1000;
export const MINUTE_MS = 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

export interface TimelineSlot {
    key: string;
    bucketKey: number;
    label: string;
    startedAt: number;
}

const PAD2_TABLE: readonly string[] = Array.from({length: 60}, (_, n) => (n < 10 ? `0${n}` : String(n)));

/** 返回时间戳对应本地时区的 00:00:00.000 毫秒值。 */
export function localDayStart(timestamp: number): number {
    const date = new Date(timestamp);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
}

/** 按本地日历偏移天数并归一化到本地零点，自动兼容夏令时 23/25 小时日。 */
export function shiftLocalDays(timestamp: number, deltaDays: number): number {
    const date = new Date(timestamp);
    date.setDate(date.getDate() + deltaDays);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
}

/** 把时间戳编码为可排序且不受夏令时漂移影响的本地日历整数 YYYYMMDD。 */
export function localDayKey(timestamp: number): number {
    const date = new Date(timestamp);
    return date.getFullYear() * 10_000 + (date.getMonth() + 1) * 100 + date.getDate();
}

/** 把 YYYYMMDD 本地日键还原为本地零点毫秒时间戳。 */
export function dayKeyToLocalStart(dayKey: number): number {
    const year = Math.floor(dayKey / 10_000);
    const month = Math.floor((dayKey % 10_000) / 100) - 1;
    const day = dayKey % 100;
    return new Date(year, month, day, 0, 0, 0, 0).getTime();
}

/**
 * 以本地零点为基准切小时，使 UTC+5:30 / UTC+5:45 等半小时/刻钟时区不会跨本地日。
 */
export function localHourBucketStart(timestamp: number): number {
    const dayStart = localDayStart(timestamp);
    return dayStart + Math.floor((timestamp - dayStart) / HOUR_MS) * HOUR_MS;
}

/** 用整分钟纪元编码小时桶主键，比 13 位毫秒更紧凑且完整保留半小时时区偏移。 */
export function localHourMinuteKey(timestamp: number): number {
    return Math.floor(localHourBucketStart(timestamp) / MINUTE_MS);
}

/** 把小时桶分钟键还原为毫秒时间戳。 */
export function hourMinuteKeyToTimestamp(hourMinKey: number): number {
    return hourMinKey * MINUTE_MS;
}

/** 计算范围起点本地零点毫秒时间戳。 */
export function getStatsRangeStart(range: StatsRange, now: number): number {
    const today = localDayStart(now);
    if (range === 'today') return today;
    return shiftLocalDays(today, range === '7d' ? -6 : -29);
}

/** 计算范围起点的本地日键 YYYYMMDD。 */
export function getStatsRangeStartDayKey(range: StatsRange, now: number): number {
    return localDayKey(getStatsRangeStart(range, now));
}

/** 计算小时汇总的保留截止分钟键（保留最近 retentionHours 小时）。 */
export function getHourlyRetentionCutoffKey(now: number, retentionHours: number): number {
    return localHourMinuteKey(now - retentionHours * HOUR_MS);
}

/** 计算日汇总的保留截止日键（保留最近 retentionDays 天）。 */
export function getDailyRetentionCutoffKey(now: number, retentionDays: number): number {
    return localDayKey(shiftLocalDays(localDayStart(now), -(retentionDays - 1)));
}

/** 生成今日逐小时槽位；夏令时切换日自然产出 23 或 25 个唯一槽位。 */
export function buildHourlyTimelineAxis(now: number): TimelineSlot[] {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    const todayStart = date.getTime();
    date.setDate(date.getDate() + 1);
    date.setHours(0, 0, 0, 0);
    const tomorrowStart = date.getTime();
    const slots: TimelineSlot[] = [];
    for (let startedAt = todayStart; startedAt < tomorrowStart; startedAt += HOUR_MS) {
        date.setTime(startedAt);
        const bucketKey = Math.floor(startedAt / MINUTE_MS);
        slots.push({
            key: `hour:${bucketKey}`,
            bucketKey,
            label: `${PAD2_TABLE[date.getHours()]}:${PAD2_TABLE[date.getMinutes()]}`,
            startedAt,
        });
    }
    return slots;
}

/** 生成 7 天或 30 天逐日槽位。 */
export function buildDailyTimelineAxis(range: Exclude<StatsRange, 'today'>, now: number): TimelineSlot[] {
    const days = range === '7d' ? 7 : 30;
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - (days - 1));
    date.setHours(0, 0, 0, 0);
    const slots = new Array<TimelineSlot>(days);
    for (let index = 0; index < days; index += 1) {
        if (index > 0) {
            date.setDate(date.getDate() + 1);
            date.setHours(0, 0, 0, 0);
        }
        const startedAt = date.getTime();
        const year = date.getFullYear();
        const month = date.getMonth() + 1;
        const day = date.getDate();
        slots[index] = {
            key: `${year}-${PAD2_TABLE[month]}-${PAD2_TABLE[day]}`,
            bucketKey: year * 10_000 + month * 100 + day,
            label: `${month}/${day}`,
            startedAt,
        };
    }
    return slots;
}

/** 校验并归一化范围枚举，无效值退回默认值。 */
export function normalizeStatsRange(value: unknown, fallback: StatsRange = '7d'): StatsRange {
    return value === 'today' || value === '7d' || value === '30d'
        ? value
        : fallback;
}
