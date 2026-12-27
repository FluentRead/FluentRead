/**
 * @file src/services/translation/cache.ts
 *
 * 文件职责：实现扩展自有的翻译结果缓存，统一键规范化、确定超限写入的早拒绝、TTL、可配置双容量限制、有界字节内存热层和 Dexie 持久层。
 * 主要内容：定义缓存 identity/record、canonicalize 与两段式前缀摘要 buildTranslationCacheKey，维护 FluentReadCacheDatabase 与事务内增量用量汇总，并通过 translationCache 提供读取、直接/合批写回、粗粒度持久化 LRU、过期清理、阈值设置和用量统计；缓存读写故障降级，管理故障向 UI 如实报告。 可核对的公开符号包括 TRANSLATION_CACHE_VERSION、TRANSLATION_CACHE_TTL_MS、TRANSLATION_CACHE_MAX_ENTRY_BYTES、TRANSLATION_CACHE_MEMORY_ENTRIES、TRANSLATION_CACHE_MEMORY_MAX_BYTES、TRANSLATION_CACHE_TOUCH_MIN_DELTA_MS、TranslationCacheIdentity、TranslationCacheRecord。
 * 模块边界：本文件位于翻译 application service 层，负责用例编排和端口契约；不挂载页面 UI，且不应把某家供应商的网络细节扩散到 feature，具体 HTTP 协议由 providers/platform 实现。
 */

import {sha256Hex} from '@/src/shared/function/sha256';
import Dexie, { type Table } from 'dexie';
import {
  normalizeTranslationCacheLimits,
  type TranslationCacheLimits,
} from '@/src/core/config/translationCache';

import type {TranslationCacheEntry, TranslationCacheScope, TranslationCacheWriteOptions} from './types';

export type {TranslationCacheEntry, TranslationCacheScope, TranslationCacheWriteOptions};

// v3 放弃旧语言映射可能以繁体身份存入的简体或粤语译文；继续保留 v2 的上下文回显门禁。
export const TRANSLATION_CACHE_VERSION = 3;
export const TRANSLATION_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const TRANSLATION_CACHE_VIDEO_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 在既有总容量内为视频字幕保留最多一半的保护配额，超出部分仍与网页按 LRU 共享淘汰。 */
export const TRANSLATION_CACHE_VIDEO_RESERVE_RATIO = 0.5;
export const TRANSLATION_CACHE_MAX_ENTRY_BYTES = 256 * 1024;
export const TRANSLATION_CACHE_MEMORY_ENTRIES = 4096;
export const TRANSLATION_CACHE_MEMORY_MAX_BYTES = 4 * 1024 * 1024;
/** 命中后访问时间只是 LRU 排序提示；短窗口内合并为一次读写事务，避免整页命中逐条排队写库。 */
export const TRANSLATION_CACHE_TOUCH_FLUSH_MS = 32;
/** 粗粒度持久化 LRU 阈值：60 秒内的重复命中仅推进 L1 内存顺序，不再触发 IndexedDB 写放大。 */
export const TRANSLATION_CACHE_TOUCH_MIN_DELTA_MS = 60_000;
/** 延迟写回合并窗口与条目上限：将短时间内并发产生的单条/小批写入折叠为单次 IndexedDB 批量事务。 */
export const TRANSLATION_CACHE_WRITE_COALESCE_MS = 120;
export const TRANSLATION_CACHE_WRITE_COALESCE_MAX_ENTRIES = 64;
/** 常规写入且未超容量时，过期索引全扫按短周期节流；读取路径仍逐条校验 TTL，保证不返回过期译文。 */
const TRANSLATION_CACHE_EXPIRED_SWEEP_INTERVAL_MS = 60_000;
/** 启动期 setLimits 与 cleanup 紧邻触发时跳过重复维护事务，避免 SW 冷启动多跑一次整库扫表。 */
const TRANSLATION_CACHE_CLEANUP_COALESCE_MS = 2_000;

export interface TranslationCacheIdentity {
  [key: string]: unknown;
}

export interface TranslationCacheRecord {
  key: string;
  translation: string;
  createdAt: number;
  lastAccessedAt: number;
  expiresAt: number;
  byteSize: number;
  scope?: TranslationCacheScope;
}

interface SortedKeyShape {
  rawKeys: readonly string[];
  keys: readonly string[];
  prefixes: readonly string[];
}

const MAX_SORTED_KEY_SHAPES = 256;
const MAX_RECENT_KEY_SHAPES = 4;
const MAX_CACHE_KEY_MEMO = 512;
const MAX_CACHE_KEY_MEMO_PAYLOAD_LENGTH = 2048;
const MAX_LARGE_FIELD_DIGEST_MEMO = 128;
const MAX_PREFIX_DIGEST_MEMO = 256;
const LARGE_FIELD_DIGEST_THRESHOLD = 256;
const sortedKeyShapes = new Map<string, SortedKeyShape>();
const cacheKeyMemo = new Map<string, string>();
const largeFieldDigestMemo = new Map<string, string>();
const prefixDigestMemo = new Map<string, string>();
const recentKeyShapes: SortedKeyShape[] = [];

function sameKeyOrder(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function rememberRecentKeyShape(shape: SortedKeyShape): void {
  recentKeyShapes.unshift(shape);
  if (recentKeyShapes.length > MAX_RECENT_KEY_SHAPES) recentKeyShapes.pop();
}

function getSortedKeyShape(rawKeys: readonly string[]): SortedKeyShape {
  for (let index = 0; index < recentKeyShapes.length; index += 1) {
    const recent = recentKeyShapes[index]!;
    if (sameKeyOrder(rawKeys, recent.rawKeys)) return recent;
  }
  let signature = '';
  for (let index = 0; index < rawKeys.length; index += 1) {
    const key = rawKeys[index]!;
    signature += `${key.length}:${key},`;
  }
  const cached = sortedKeyShapes.get(signature);
  if (cached) {
    rememberRecentKeyShape(cached);
    return cached;
  }
  const keys = rawKeys.slice().sort((left, right) => left.localeCompare(right));
  const prefixes = keys.map((key) => `${JSON.stringify(key)}:`);
  const shape: SortedKeyShape = {rawKeys, keys, prefixes};
  if (sortedKeyShapes.size >= MAX_SORTED_KEY_SHAPES) sortedKeyShapes.clear();
  sortedKeyShapes.set(signature, shape);
  rememberRecentKeyShape(shape);
  return shape;
}

const JSON_ESCAPE_NEEDED = /["\\\u0000-\u001f\ud800-\udfff]/;

function stringifySimpleString(value: string): string {
  return JSON_ESCAPE_NEEDED.test(value) ? JSON.stringify(value) : `"${value}"`;
}

/**
 * 对结构化缓存身份做确定性序列化。
 * 对象字段顺序不能改变 key，用户文本也不能直接拼接成带分隔符的 key。
 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value === 'undefined') return 'null';
  if (typeof value === 'string') return stringifySimpleString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'bigint') return `"${value.toString()}"`;

  if (Array.isArray(value)) {
    let output = '[';
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) output += ',';
      output += canonicalize(value[index]);
    }
    return `${output}]`;
  }

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const rawKeys = Object.keys(record);
    if (rawKeys.length === 0) return '{}';
    const shape = getSortedKeyShape(rawKeys);
    let output = '{';
    let written = false;
    for (let index = 0; index < shape.keys.length; index += 1) {
      const item = record[shape.keys[index]!];
      if (typeof item === 'undefined') continue;
      if (written) output += ',';
      output += shape.prefixes[index]! + canonicalize(item);
      written = true;
    }
    return `${output}}`;
  }

  return stringifySimpleString(String(value));
}

function digestLargeField(value: string): string {
  const cached = largeFieldDigestMemo.get(value);
  if (cached !== undefined) return cached;
  const digest = `["__sha256__","${sha256Hex(value)}"]`;
  if (largeFieldDigestMemo.size >= MAX_LARGE_FIELD_DIGEST_MEMO) {
    largeFieldDigestMemo.delete(largeFieldDigestMemo.keys().next().value!);
  }
  largeFieldDigestMemo.set(value, digest);
  return digest;
}

function getPrefixDigest(prefixPayload: string): string {
  const cached = prefixDigestMemo.get(prefixPayload);
  if (cached !== undefined) return cached;
  const digest = sha256Hex(prefixPayload);
  if (prefixDigestMemo.size >= MAX_PREFIX_DIGEST_MEMO) {
    prefixDigestMemo.delete(prefixDigestMemo.keys().next().value!);
  }
  prefixDigestMemo.set(prefixPayload, digest);
  return digest;
}

function memoizeCacheKey(payload: string): string {
  if (payload.length > MAX_CACHE_KEY_MEMO_PAYLOAD_LENGTH) {
    return `v${TRANSLATION_CACHE_VERSION}:${sha256Hex(payload)}`;
  }
  const cached = cacheKeyMemo.get(payload);
  if (cached !== undefined) return cached;
  const key = `v${TRANSLATION_CACHE_VERSION}:${sha256Hex(payload)}`;
  if (cacheKeyMemo.size >= MAX_CACHE_KEY_MEMO) {
    cacheKeyMemo.delete(cacheKeyMemo.keys().next().value!);
  }
  cacheKeyMemo.set(payload, key);
  return key;
}

/**
 * 从结构化请求身份生成带版本的不可读 key。
 * 两段式前缀摘要：当身份包含 sourceText 时，先对共享配置与长字段（如 4KB pageContext）做稳定前缀哈希并缓存，
 * 避免同页数百段重复转义和散列整份 pageContext。
 */
export function buildTranslationCacheKey(identity: TranslationCacheIdentity): string {
  if (identity.sourceText !== undefined) {
    const rawKeys = Object.keys(identity);
    const shape = getSortedKeyShape(rawKeys);
    let prefixPayload = `{"version":${TRANSLATION_CACHE_VERSION}`;
    for (let index = 0; index < shape.keys.length; index += 1) {
      const key = shape.keys[index]!;
      if (key === 'sourceText' || key === 'version') continue;
      const item = identity[key];
      if (typeof item === 'undefined') continue;
      prefixPayload += `,${shape.prefixes[index]!}${typeof item === 'string' && item.length > LARGE_FIELD_DIGEST_THRESHOLD ? digestLargeField(item) : canonicalize(item)}`;
    }
    prefixPayload += '}';
    const prefixDigest = getPrefixDigest(prefixPayload);
    return memoizeCacheKey(`${prefixDigest}\0${canonicalize(identity.sourceText)}`);
  }
  const payload = canonicalize({
    version: TRANSLATION_CACHE_VERSION,
    ...identity,
  });
  return memoizeCacheKey(payload);
}

/** 无分配计算精确 UTF-8 字节数（与 TextEncoder.encode 对 ASCII/多字节/代理对/孤立代理替换 U+FFFD 及非字符串强转的结果一致）。 */
function getByteSize(value: string): number {
  const text = typeof value === 'string' ? value : String(value);
  let bytes = 0;
  const length = text.length;
  for (let index = 0; index < length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 < length) {
        const next = text.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          index += 1;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

interface TranslationCacheTotals {
  id: 'totals';
  bytes: number;
  entries: number;
  videoBytes: number;
  videoEntries: number;
}

export interface TranslationCacheStats extends TranslationCacheLimits {
  bytes: number;
  entries: number;
}

class FluentReadCacheDatabase extends Dexie {
  entries!: Table<TranslationCacheRecord, string>;
  totals!: Table<TranslationCacheTotals, string>;

  constructor() {
    super('FluentReadTranslationCache');
    this.version(1).stores({
      entries: '&key, createdAt, expiresAt, lastAccessedAt',
    });
    this.version(2).stores({
      entries: '&key, createdAt, expiresAt, lastAccessedAt',
    });
    this.version(3).stores({
      entries: '&key, createdAt, expiresAt, lastAccessedAt',
      totals: '&id',
    });
  }
}

export const translationCacheDb = new FluentReadCacheDatabase();

function isExpired(record: TranslationCacheRecord, now: number): boolean {
  if (record.scope === 'video') {
    return record.expiresAt <= now || record.createdAt + TRANSLATION_CACHE_VIDEO_TTL_MS <= now;
  }
  return record.expiresAt <= now || record.createdAt + TRANSLATION_CACHE_TTL_MS <= now;
}

function adjustTotals(
  totals: TranslationCacheTotals,
  record: Pick<TranslationCacheRecord, 'byteSize' | 'scope'>,
  sign: 1 | -1,
): void {
  totals.bytes += sign * record.byteSize;
  totals.entries += sign;
  if (record.scope === 'video') {
    totals.videoBytes += sign * record.byteSize;
    totals.videoEntries += sign;
  }
}

function shouldPruneOnWrite(
  totals: TranslationCacheTotals,
  limits: TranslationCacheLimits,
  lastExpiredSweepAt: number | null,
  now: number,
): boolean {
  return totals.entries > limits.maxEntries
    || totals.bytes > limits.maxBytes
    || lastExpiredSweepAt === null
    || now < lastExpiredSweepAt
    || now - lastExpiredSweepAt >= TRANSLATION_CACHE_EXPIRED_SWEEP_INTERVAL_MS;
}

/**
 * 翻译缓存由后台统一持有，IndexedDB 之外再保留一层带条目数与总字节双上限的热数据内存缓存。
 * 读取、写入和维护失败会降级为未命中，使无痕模式、禁用 IndexedDB 或配额不足时仍能翻译。
 */
class TranslationCache {
  private readonly memory = new Map<string, TranslationCacheRecord>();
  private memoryBytes = 0;
  /** 待写回的访问时间：按 key 保留最新时间与记录创建时间，写回时拒绝被替换的新记录。 */
  private readonly pendingTouches = new Map<string, {createdAt: number; lastAccessedAt: number}>();
  private touchFlushTimer: ReturnType<typeof setTimeout> | undefined;
  private inFlightTouchFlush: Promise<void> | undefined;
  /** 写后合并缓冲：立即进入 L1 内存，短窗口或满 64 条时合批落盘。 */
  private readonly pendingWrites = new Map<string, TranslationCacheRecord>();
  private readonly inFlightWrites = new Map<string, TranslationCacheRecord>();
  private pendingWriteWaiters: Array<(ok: boolean) => void> = [];
  private writeFlushTimer: ReturnType<typeof setTimeout> | undefined;
  private inFlightWriteFlush: Promise<void> | undefined;
  private writeRetryDelayMs = 0;
  private limits = normalizeTranslationCacheLimits(undefined);
  private clearEpoch = 0;
  private contentRevision = 0;
  private pruneRevision = 0;
  private lastExpiredSweepAt: number | null = null;
  private lastMaintainedAt: number | null = null;
  private lastMaintainedEpoch = -1;
  private readonly keyRevisions = new Map<string, number>();

  private bumpKeyRevision(key: string): void {
    this.keyRevisions.delete(key);
    this.keyRevisions.set(key, this.contentRevision);
    if (this.keyRevisions.size > 512) {
      this.keyRevisions.delete(this.keyRevisions.keys().next().value!);
    }
  }

  private getKeyRevision(key: string): number {
    return this.keyRevisions.get(key) ?? 0;
  }

  private deleteMemoryEntry(key: string): void {
    const existing = this.memory.get(key);
    if (!existing) return;
    this.memory.delete(key);
    this.memoryBytes -= existing.byteSize;
  }

  private remember(record: TranslationCacheRecord): void {
    this.deleteMemoryEntry(record.key);
    this.memory.set(record.key, record);
    this.memoryBytes += record.byteSize;
    while (
      this.memory.size > TRANSLATION_CACHE_MEMORY_ENTRIES
      || (this.memoryBytes > TRANSLATION_CACHE_MEMORY_MAX_BYTES && this.memory.size > 1)
    ) {
      const oldestKey = this.memory.keys().next().value as string;
      this.deleteMemoryEntry(oldestKey);
    }
  }

  /** 元数据只在旧数据库首次使用时遍历重建，正常读写始终在同一事务内增量维护。 */
  private async readTotals(): Promise<TranslationCacheTotals> {
    const existing = await translationCacheDb.totals.get('totals');
    if (existing && typeof existing.videoBytes === 'number' && typeof existing.videoEntries === 'number') {
      return existing;
    }
    const totals: TranslationCacheTotals = { id: 'totals', bytes: 0, entries: 0, videoBytes: 0, videoEntries: 0 };
    await translationCacheDb.entries.each((record) => {
      adjustTotals(totals, record, 1);
    });
    return totals;
  }

  private async deleteRecords(
    records: readonly Pick<TranslationCacheRecord, 'key' | 'byteSize' | 'scope'>[],
    totals: TranslationCacheTotals,
  ): Promise<void> {
    if (records.length === 0) return;
    const keys = records.map((record) => record.key);
    await translationCacheDb.entries.bulkDelete(keys);
    this.contentRevision += 1;
    this.pruneRevision += 1;
    for (const record of records) {
      this.deleteMemoryEntry(record.key);
      adjustTotals(totals, record, -1);
    }
  }

  /** 过期索引先回收无效条目，再沿访问时间索引在既有总预算内对视频/网页做对称配额保护淘汰。 */
  private async prune(totals: TranslationCacheTotals, now: number): Promise<Set<string>> {
    // 存在视频字幕条目（TTL 1–30 天）时抬高 createdAt 兜底阈值，避免 60s 清理扫描全部有效视频条目。
    const expiredRecords: TranslationCacheRecord[] = [];
    const expiredQuery = translationCacheDb.entries.where('expiresAt').belowOrEqual(now);
    await (totals.videoEntries > 0
      ? expiredQuery.or('createdAt').belowOrEqual(now - TRANSLATION_CACHE_VIDEO_TTL_MS)
      : expiredQuery.or('createdAt').belowOrEqual(now - TRANSLATION_CACHE_TTL_MS))
      .each((record) => {
        if (!isExpired(record, now)) return;
        expiredRecords.push(record);
      });
    await this.deleteRecords(expiredRecords, totals);
    const removedKeys = expiredRecords.map((record) => record.key);

    if (totals.entries > this.limits.maxEntries || totals.bytes > this.limits.maxBytes) {
      const videoCapEntries = Math.floor(this.limits.maxEntries * TRANSLATION_CACHE_VIDEO_RESERVE_RATIO);
      const videoCapBytes = Math.floor(this.limits.maxBytes * TRANSLATION_CACHE_VIDEO_RESERVE_RATIO);
      const webCapEntries = this.limits.maxEntries - videoCapEntries;
      const webCapBytes = this.limits.maxBytes - videoCapBytes;
      const evictedRecords: TranslationCacheRecord[] = [];
      let pendingEntries = totals.entries;
      let pendingBytes = totals.bytes;
      let pendingVideoEntries = totals.videoEntries;
      let pendingVideoBytes = totals.videoBytes;
      await translationCacheDb.entries.orderBy('lastAccessedAt')
        .until(() => pendingEntries <= this.limits.maxEntries && pendingBytes <= this.limits.maxBytes)
        .each((record) => {
          const isVideo = record.scope === 'video';
          const overEntries = pendingEntries > this.limits.maxEntries && (
            isVideo
              ? pendingVideoEntries > videoCapEntries
              : pendingEntries - pendingVideoEntries > webCapEntries
          );
          const overBytes = pendingBytes > this.limits.maxBytes && (
            isVideo
              ? pendingVideoBytes > videoCapBytes
              : pendingBytes - pendingVideoBytes > webCapBytes
          );
          if (!overEntries && !overBytes) return;
          evictedRecords.push(record);
          pendingEntries -= 1;
          pendingBytes -= record.byteSize;
          if (isVideo) {
            pendingVideoEntries -= 1;
            pendingVideoBytes -= record.byteSize;
          }
        });
      await this.deleteRecords(evictedRecords, totals);
      for (const record of evictedRecords) removedKeys.push(record.key);
    }
    this.lastExpiredSweepAt = now;
    return new Set(removedKeys);
  }

  private async maintain(now: number): Promise<TranslationCacheStats> {
    await this.flushPendingWrites();
    await this.flushPendingTouches();
    const epoch = this.clearEpoch;
    return translationCacheDb.transaction('rw', translationCacheDb.entries, translationCacheDb.totals, async () => {
      const totals = await this.readTotals();
      await this.prune(totals, now);
      await translationCacheDb.totals.put(totals);
      this.lastMaintainedAt = now;
      this.lastMaintainedEpoch = epoch;
      return { bytes: totals.bytes, entries: totals.entries, ...this.limits };
    });
  }

  private touch(record: TranslationCacheRecord, now: number): void {
    const shouldPersist = now - record.lastAccessedAt >= TRANSLATION_CACHE_TOUCH_MIN_DELTA_MS;
    if (shouldPersist) {
      record.lastAccessedAt = now;
    }
    this.remember(record);
    if (!shouldPersist) return;
    // 同一记录对象的访问时间单调递增，直接覆盖即可；写回时再与库内时间取最大值。
    this.pendingTouches.set(record.key, {createdAt: record.createdAt, lastAccessedAt: record.lastAccessedAt});
    this.touchFlushTimer ??= setTimeout(() => {
      this.touchFlushTimer = undefined;
      if (!this.inFlightTouchFlush && this.pendingTouches.size > 0) void this.flushTouches();
    }, TRANSLATION_CACHE_TOUCH_FLUSH_MS);
  }

  /** 淘汰和统计依赖库内 LRU 顺序；进入维护事务前排空在途与待刷访问时间。 */
  private async flushPendingTouches(): Promise<void> {
    while (this.inFlightTouchFlush || this.touchFlushTimer !== undefined) {
      if (this.inFlightTouchFlush) {
        await this.inFlightTouchFlush;
        continue;
      }
      clearTimeout(this.touchFlushTimer);
      await this.flushTouches();
    }
  }

  /** 一次事务批量写回访问时间；只推进同一条记录的时间，旧代际或被替换的记录不能被覆盖。 */
  private async flushTouches(): Promise<void> {
    this.touchFlushTimer = undefined;
    const epoch = this.clearEpoch;
    const touches = [...this.pendingTouches];
    this.pendingTouches.clear();
    const task = (async () => {
      try {
        await translationCacheDb.transaction('rw', translationCacheDb.entries, async () => {
          const records = await translationCacheDb.entries.bulkGet(touches.map(([key]) => key));
          const updated = records.flatMap((current, index) => {
            const touch = touches[index]![1];
            if (!current || epoch !== this.clearEpoch || current.createdAt !== touch.createdAt
              || current.lastAccessedAt >= touch.lastAccessedAt) return [];
            return [{...current, lastAccessedAt: touch.lastAccessedAt}];
          });
          if (updated.length > 0) await translationCacheDb.entries.bulkPut(updated);
        });
      } catch (error) {
        console.warn('[FluentRead] translation cache read failed:', error);
      } finally {
        this.inFlightTouchFlush = undefined;
        if (this.pendingTouches.size > 0) {
          if (this.touchFlushTimer !== undefined) {
            clearTimeout(this.touchFlushTimer);
            this.touchFlushTimer = undefined;
          }
          void this.flushTouches();
        }
      }
    })();
    this.inFlightTouchFlush = task;
    await task;
  }

  /** 排空全部延迟合并写入；clear / getStats / setLimits / cleanup 及直接写入前均调用此屏障。 */
  async flushPendingWrites(): Promise<void> {
    while (this.inFlightWriteFlush || this.writeFlushTimer !== undefined || this.pendingWrites.size > 0) {
      if (this.inFlightWriteFlush) {
        await this.inFlightWriteFlush;
        continue;
      }
      clearTimeout(this.writeFlushTimer);
      this.writeFlushTimer = undefined;
      await this.drainWriteBuffer();
    }
  }

  private async drainWriteBuffer(): Promise<void> {
    this.writeFlushTimer = undefined;
    const records = [...this.pendingWrites.values()];
    const waiters = this.pendingWriteWaiters;
    this.pendingWrites.clear();
    this.pendingWriteWaiters = [];
    for (const record of records) this.inFlightWrites.set(record.key, record);
    const epoch = this.clearEpoch;
    const latestNow = records.reduce((max, item) => Math.max(max, item.createdAt), 0);
    const task = (async () => {
      let ok = false;
      let cleared = false;
      try {
        await translationCacheDb.transaction('rw', translationCacheDb.entries, translationCacheDb.totals, async () => {
          if (epoch !== this.clearEpoch) {
            cleared = true;
            return;
          }
          const totals = await this.readTotals();
          const keys = records.map((record) => record.key);
          const previousRecords = await translationCacheDb.entries.bulkGet(keys);
          for (let index = 0; index < records.length; index += 1) {
            const record = records[index]!;
            const previous = previousRecords[index];
            if (previous) adjustTotals(totals, previous, -1);
            adjustTotals(totals, record, 1);
          }
          await translationCacheDb.entries.bulkPut(records);
          this.contentRevision += 1;
          for (const key of keys) this.bumpKeyRevision(key);
          if (shouldPruneOnWrite(totals, this.limits, this.lastExpiredSweepAt, latestNow)) {
            await this.prune(totals, latestNow);
          }
          await translationCacheDb.totals.put(totals);
          ok = true;
        });
      } catch (error) {
        console.warn('[FluentRead] translation cache write failed:', error);
      } finally {
        for (const record of records) {
          if (this.inFlightWrites.get(record.key) === record) this.inFlightWrites.delete(record.key);
        }
        this.inFlightWriteFlush = undefined;
        if (!cleared) {
          this.writeRetryDelayMs = ok
            ? 0
            : this.writeRetryDelayMs === 0
              ? TRANSLATION_CACHE_WRITE_COALESCE_MS
              : Math.min(30_000, this.writeRetryDelayMs * 2);
        }
        for (const resolve of waiters) resolve(ok);
        if (this.pendingWrites.size > 0) {
          if (this.writeFlushTimer !== undefined) {
            clearTimeout(this.writeFlushTimer);
            this.writeFlushTimer = undefined;
          }
          if (ok || cleared) {
            void this.drainWriteBuffer();
          } else {
            this.writeFlushTimer = setTimeout(() => {
              this.writeFlushTimer = undefined;
              void this.drainWriteBuffer();
            }, this.writeRetryDelayMs);
          }
        }
      }
    })();
    this.inFlightWriteFlush = task;
    await task;
  }

  private buildValidatedRecord(
    key: string,
    translation: string,
    now: number,
    scope?: TranslationCacheScope,
  ): TranslationCacheRecord | null {
    // UTF-16 单元数只是字节下界：仅提前拒绝确定超限的字符串，其余仍按原计费。
    if (typeof key === 'string' && typeof translation === 'string'
      && key.length + translation.length > TRANSLATION_CACHE_MAX_ENTRY_BYTES) return null;
    const byteSize = getByteSize(key) + getByteSize(translation);
    if (!translation || byteSize > TRANSLATION_CACHE_MAX_ENTRY_BYTES) return null;
    const record: TranslationCacheRecord = {
      key,
      translation,
      createdAt: now,
      lastAccessedAt: now,
      expiresAt: now + TRANSLATION_CACHE_TTL_MS,
      byteSize,
    };
    if (scope === 'video') {
      record.scope = 'video';
      record.expiresAt = now + TRANSLATION_CACHE_VIDEO_TTL_MS;
    }
    return record;
  }

  /** 延迟合并写入：立即更新 L1 热层，在短窗口或达到 64 条时单事务批量落盘。 */
  setDeferred(
    key: string,
    translation: string,
    now = Date.now(),
    options?: TranslationCacheWriteOptions,
  ): Promise<boolean> {
    const record = this.buildValidatedRecord(key, translation, now, options?.scope);
    if (!record) return Promise.resolve(false);
    return this.enqueueDeferredRecords([record]);
  }

  setManyDeferred(entries: readonly TranslationCacheEntry[], now = Date.now()): Promise<boolean> {
    if (entries.length === 0) return Promise.resolve(true);
    const records: TranslationCacheRecord[] = [];
    for (const {key, value, scope} of entries) {
      if (typeof key !== 'string' || typeof value !== 'string' || !value) continue;
      const record = this.buildValidatedRecord(key, value, now, scope);
      if (record) records.push(record);
    }
    if (records.length === 0) return Promise.resolve(false);
    return this.enqueueDeferredRecords(records);
  }

  private enqueueDeferredRecords(records: readonly TranslationCacheRecord[]): Promise<boolean> {
    for (const record of records) {
      this.pendingTouches.delete(record.key);
      this.contentRevision += 1;
      this.bumpKeyRevision(record.key);
      this.remember(record);
      this.pendingWrites.set(record.key, record);
    }
    return new Promise<boolean>((resolve) => {
      this.pendingWriteWaiters.push(resolve);
      if (this.pendingWrites.size >= TRANSLATION_CACHE_WRITE_COALESCE_MAX_ENTRIES && this.writeRetryDelayMs === 0) {
        if (this.writeFlushTimer !== undefined) {
          clearTimeout(this.writeFlushTimer);
          this.writeFlushTimer = undefined;
        }
        if (!this.inFlightWriteFlush) void this.drainWriteBuffer();
        return;
      }
      this.writeFlushTimer ??= setTimeout(() => {
        this.writeFlushTimer = undefined;
        if (!this.inFlightWriteFlush && this.pendingWrites.size > 0) void this.drainWriteBuffer();
      }, this.writeRetryDelayMs || TRANSLATION_CACHE_WRITE_COALESCE_MS);
    });
  }

  private async removeExpired(key: string, now: number, epoch: number): Promise<void> {
    await translationCacheDb.transaction('rw', translationCacheDb.entries, translationCacheDb.totals, async () => {
      if (epoch !== this.clearEpoch) return;
      const record = await translationCacheDb.entries.get(key);
      // 读取和删除之间可能写入了同 key 新值，不能用旧内存记录删除新译文。
      if (!record || !isExpired(record, now)) return;
      const totals = await this.readTotals();
      await this.deleteRecords([record], totals);
      await translationCacheDb.totals.put(totals);
    });
  }

  private readPendingRecord(key: string): TranslationCacheRecord | undefined {
    return this.pendingWrites.get(key) ?? this.inFlightWrites.get(key);
  }

  async get(key: string, now = Date.now()): Promise<string | null> {
    const epoch = this.clearEpoch;
    const pruneRevision = this.pruneRevision;
    const keyRevision = this.getKeyRevision(key);
    const memoryRecord = this.memory.get(key);
    if (memoryRecord) {
      if (isExpired(memoryRecord, now)) {
        this.deleteMemoryEntry(key);
        void this.removeExpired(key, now, epoch).catch((error) => {
          console.warn('[FluentRead] translation cache read failed:', error);
        });
        return null;
      }
      this.touch(memoryRecord, now);
      return memoryRecord.translation;
    }
    const pendingRecord = this.readPendingRecord(key);
    if (pendingRecord) {
      if (isExpired(pendingRecord, now)) {
        if (this.pendingWrites.get(key) === pendingRecord) this.pendingWrites.delete(key);
        return null;
      }
      this.touch(pendingRecord, now);
      return pendingRecord.translation;
    }

    try {
      const record = await translationCacheDb.entries.get(key);
      if (epoch !== this.clearEpoch || pruneRevision !== this.pruneRevision
        || this.getKeyRevision(key) !== keyRevision || !record) return null;
      if (isExpired(record, now)) {
        await this.removeExpired(key, now, epoch);
        return null;
      }
      this.touch(record, now);
      return record.translation;
    } catch (error) {
      console.warn('[FluentRead] translation cache read failed:', error);
      return null;
    }
  }

  async set(
    key: string,
    translation: string,
    now = Date.now(),
    options?: TranslationCacheWriteOptions,
  ): Promise<boolean> {
    const record = this.buildValidatedRecord(key, translation, now, options?.scope);
    if (!record) return false;
    await this.flushPendingWrites();
    const epoch = this.clearEpoch;
    let persisted = false;
    let writeRevision = this.contentRevision;
    // 解耦普通写入与访问时间批量刷盘：被覆写的键直接移除待刷 touch，避免写路径被 200+ 条 LRU 回写阻塞。
    this.pendingTouches.delete(key);
    try {
      await translationCacheDb.transaction('rw', translationCacheDb.entries, translationCacheDb.totals, async () => {
        if (epoch !== this.clearEpoch) return;
        const totals = await this.readTotals();
        const previous = await translationCacheDb.entries.get(key);
        if (previous) adjustTotals(totals, previous, -1);
        adjustTotals(totals, record, 1);
        await translationCacheDb.entries.put(record);
        this.contentRevision += 1;
        this.bumpKeyRevision(key);
        // 新值提交后若被其他写入推进修订号而跳过晋升，也不能留下同 key 的旧热值。
        this.deleteMemoryEntry(key);
        const removed = shouldPruneOnWrite(totals, this.limits, this.lastExpiredSweepAt, now)
          ? await this.prune(totals, now) : null;
        await translationCacheDb.totals.put(totals);
        // 调用方时钟回退时新值也可能成为 LRU 候选；被逐出的写入不能重新进入热层。
        persisted = removed === null || !removed.has(key);
        writeRevision = this.contentRevision;
      });
      if (!persisted || epoch !== this.clearEpoch || writeRevision !== this.contentRevision) return false;
      this.remember(record);
      return true;
    } catch (error) {
      console.warn('[FluentRead] translation cache write failed:', error);
      return false;
    }
  }

  private async removeExpiredMany(keys: readonly string[], now: number, epoch: number): Promise<void> {
    await translationCacheDb.transaction('rw', translationCacheDb.entries, translationCacheDb.totals, async () => {
      if (epoch !== this.clearEpoch) return;
      const records = await translationCacheDb.entries.bulkGet([...keys]);
      const removable: TranslationCacheRecord[] = [];
      for (const record of records) {
        if (!record || !isExpired(record, now)) continue;
        removable.push(record);
      }
      if (removable.length === 0) return;
      const totals = await this.readTotals();
      await this.deleteRecords(removable, totals);
      await translationCacheDb.totals.put(totals);
    });
  }

  async getMany(keys: readonly string[], now = Date.now()): Promise<Array<string | null>> {
    if (keys.length === 0) return [];
    const epoch = this.clearEpoch;
    const pruneRevision = this.pruneRevision;
    const results = new Array<string | null>(keys.length).fill(null);
    const missedByKey = new Map<string, number[]>();
    const expiredMemoryKeys: string[] = [];

    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]!;
      const memoryRecord = this.memory.get(key);
      if (memoryRecord) {
        if (isExpired(memoryRecord, now)) {
          this.deleteMemoryEntry(key);
          expiredMemoryKeys.push(key);
        } else {
          this.touch(memoryRecord, now);
          results[index] = memoryRecord.translation;
        }
        continue;
      }
      const pendingRecord = this.readPendingRecord(key);
      if (pendingRecord) {
        if (isExpired(pendingRecord, now)) {
          if (this.pendingWrites.get(key) === pendingRecord) this.pendingWrites.delete(key);
        } else {
          this.touch(pendingRecord, now);
          results[index] = pendingRecord.translation;
        }
        continue;
      }
      let slots = missedByKey.get(key);
      if (!slots) {
        slots = [];
        missedByKey.set(key, slots);
      }
      slots.push(index);
    }

    if (expiredMemoryKeys.length > 0) {
      void this.removeExpiredMany(expiredMemoryKeys, now, epoch).catch((error) => {
        console.warn('[FluentRead] translation cache read failed:', error);
      });
    }
    if (missedByKey.size === 0) return results;

    try {
      const missedKeys = [...missedByKey.keys()];
      const keyRevisions = missedKeys.map((key) => this.getKeyRevision(key));
      const records = await translationCacheDb.entries.bulkGet(missedKeys);
      if (epoch !== this.clearEpoch || pruneRevision !== this.pruneRevision) return results;
      const expiredDbKeys: string[] = [];
      for (let index = 0; index < missedKeys.length; index += 1) {
        const key = missedKeys[index]!;
        if (this.getKeyRevision(key) !== keyRevisions[index]) continue;
        const record = records[index];
        if (!record) continue;
        if (isExpired(record, now)) {
          expiredDbKeys.push(record.key);
          continue;
        }
        this.touch(record, now);
        for (const slot of missedByKey.get(key)!) {
          results[slot] = record.translation;
        }
      }
      if (expiredDbKeys.length > 0) {
        await this.removeExpiredMany(expiredDbKeys, now, epoch);
      }
      return results;
    } catch (error) {
      console.warn('[FluentRead] translation cache read failed:', error);
      return results;
    }
  }

  async setMany(entries: readonly TranslationCacheEntry[], now = Date.now()): Promise<number> {
    if (entries.length === 0) return 0;
    const deduped = new Map<string, TranslationCacheRecord>();
    for (const {key, value: translation, scope} of entries) {
      if (typeof key !== 'string' || typeof translation !== 'string' || !translation) continue;
      const record = this.buildValidatedRecord(key, translation, now, scope);
      if (record) deduped.set(key, record);
    }
    const records = [...deduped.values()];
    if (records.length === 0) return 0;
    if (records.length === 1) {
      const only = records[0]!;
      return (await this.set(only.key, only.translation, now, only.scope ? {scope: only.scope} : undefined)) ? 1 : 0;
    }

    await this.flushPendingWrites();
    const epoch = this.clearEpoch;
    let persistedRecords: TranslationCacheRecord[] = [];
    let writeRevision = this.contentRevision;
    for (const record of records) this.pendingTouches.delete(record.key);
    try {
      await translationCacheDb.transaction('rw', translationCacheDb.entries, translationCacheDb.totals, async () => {
        if (epoch !== this.clearEpoch) return;
        const totals = await this.readTotals();
        const keys = records.map((record) => record.key);
        const previousRecords = await translationCacheDb.entries.bulkGet(keys);
        for (let index = 0; index < records.length; index += 1) {
          const record = records[index]!;
          const previous = previousRecords[index];
          if (previous) adjustTotals(totals, previous, -1);
          adjustTotals(totals, record, 1);
        }
        await translationCacheDb.entries.bulkPut(records);
        this.contentRevision += 1;
        for (const key of keys) {
          this.bumpKeyRevision(key);
          this.deleteMemoryEntry(key);
        }
        const removed = shouldPruneOnWrite(totals, this.limits, this.lastExpiredSweepAt, now)
          ? await this.prune(totals, now) : null;
        await translationCacheDb.totals.put(totals);
        persistedRecords = removed === null ? records : records.filter((record) => !removed.has(record.key));
        writeRevision = this.contentRevision;
      });
      if (epoch !== this.clearEpoch || writeRevision !== this.contentRevision) return 0;
      for (const record of persistedRecords) this.remember(record);
      return persistedRecords.length;
    } catch (error) {
      console.warn('[FluentRead] translation cache write failed:', error);
      return 0;
    }
  }

  async setLimits(value: TranslationCacheLimits, now = Date.now()): Promise<void> {
    this.limits = normalizeTranslationCacheLimits(value);
    await this.maintain(now);
  }

  async getStats(now = Date.now()): Promise<TranslationCacheStats> {
    // 统计同时清理过期项与超限项，使设置页面显示当前有效用量；存储故障交由 UI 如实提示。
    return this.maintain(now);
  }

  async cleanup(now = Date.now()): Promise<void> {
    if (this.lastMaintainedAt !== null
      && this.lastMaintainedEpoch === this.clearEpoch
      && now >= this.lastMaintainedAt
      && now - this.lastMaintainedAt < TRANSLATION_CACHE_CLEANUP_COALESCE_MS) {
      return;
    }
    try {
      await this.maintain(now);
    } catch (error) {
      console.warn('[FluentRead] translation cache cleanup failed:', error);
    }
  }

  async clear(): Promise<void> {
    this.clearEpoch += 1;
    this.contentRevision += 1;
    this.pruneRevision += 1;
    this.lastExpiredSweepAt = null;
    this.lastMaintainedAt = null;
    this.lastMaintainedEpoch = -1;
    this.keyRevisions.clear();
    this.memory.clear();
    this.memoryBytes = 0;
    cacheKeyMemo.clear();
    largeFieldDigestMemo.clear();
    prefixDigestMemo.clear();
    this.pendingTouches.clear();
    clearTimeout(this.touchFlushTimer);
    this.touchFlushTimer = undefined;
    clearTimeout(this.writeFlushTimer);
    this.writeFlushTimer = undefined;
    this.writeRetryDelayMs = 0;
    this.pendingWrites.clear();
    this.inFlightWrites.clear();
    const waiters = this.pendingWriteWaiters;
    this.pendingWriteWaiters = [];
    for (const resolve of waiters) resolve(false);
    if (this.inFlightWriteFlush) await this.inFlightWriteFlush;
    try {
      await translationCacheDb.transaction('rw', translationCacheDb.entries, translationCacheDb.totals, async () => {
        await translationCacheDb.entries.clear();
        // 删除汇总使首次使用旧库和清空后的重新初始化沿用同一路径。
        await translationCacheDb.totals.clear();
      });
    } catch (error) {
      console.warn('[FluentRead] translation cache clear failed:', error);
      throw error;
    }
  }
}

export const translationCache = new TranslationCache();
