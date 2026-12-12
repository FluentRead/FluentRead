/**
 * @file src/features/settings/model/searchScoring.ts
 * 文件职责：为设置中心全局搜索提供零 DOM 依赖的多词模糊与拼音/别名匹配评分纯函数。
 * 主要内容：提供查询规范化与分词、按分隔符拆词的单术语顺序子序列模糊评分、加权多字段 AND 评分及稳定排序，避免跨词拼接造成误匹配并缓存热点字段规范化结果。
 * 模块边界：仅执行纯字符串与评分计算，不持有导航目录数据、不访问浏览器 API 或 Vue 响应式状态。
 */

export interface SearchToken {
  readonly raw: string
  readonly compact: string
}

export interface WeightedSearchField {
  readonly text: string
  readonly weight: number
}

interface NormalizedFieldEntry {
  readonly lower: string
  readonly compact: string
  readonly terms: readonly string[]
}

const COMPACT_STRIP_PATTERN = /[\s+_\-./·、，,:：()（）]+/gu
const QUERY_SPLIT_PATTERN = /\s+/u
const TERM_SPLIT_PATTERN = /[\s、，,/·|;；()（）:：]+/u
const ASCII_ONLY_PATTERN = /^[\x00-\x7f]+$/u
const MAX_NORMALIZE_CACHE_ENTRIES = 1024

const fieldCache = new Map<string, NormalizedFieldEntry>()

/** 规范化单条查询词：NFKC 折半全角、去除首尾空白并转为小写。 */
export function normalizeSearchQuery(query: string): string {
  return query.trim().normalize('NFKC').toLocaleLowerCase()
}

/** 将规范化后的查询拆分为多词 token（空格分隔，采用 AND 语义）。 */
export function tokenizeSearchQuery(normalizedQuery: string): SearchToken[] {
  if (!normalizedQuery) return []
  const parts = normalizedQuery.split(QUERY_SPLIT_PATTERN)
  const tokens: SearchToken[] = []
  for (let i = 0; i < parts.length; i += 1) {
    const raw = parts[i]!
    const compact = raw.replace(COMPACT_STRIP_PATTERN, '')
    tokens.push({raw, compact: compact || raw})
  }
  return tokens
}

function getNormalizedField(value: string): NormalizedFieldEntry {
  const cached = fieldCache.get(value)
  if (cached) return cached
  const lower = value.trim().normalize('NFKC').toLocaleLowerCase()
  const compact = lower.replace(COMPACT_STRIP_PATTERN, '')
  const rawTerms = lower ? lower.split(TERM_SPLIT_PATTERN) : []
  const terms: string[] = []
  for (let i = 0; i < rawTerms.length; i += 1) {
    const term = rawTerms[i]!.replace(COMPACT_STRIP_PATTERN, '')
    if (term) terms.push(term)
  }
  const entry: NormalizedFieldEntry = {lower, compact, terms}
  if (fieldCache.size >= MAX_NORMALIZE_CACHE_ENTRIES) fieldCache.clear()
  fieldCache.set(value, entry)
  return entry
}

/**
 * 单个术语内的顺序子序列模糊评分：
 * - 至少 2 个字符且仅在单个术语内匹配，防止跨无关联词拼出误命中；
 * - ASCII 容错要求首字母一致，短词（<=4）仅容忍至多 2 字符缺省，长词要求连续命中且达到紧凑占比，避免 "lang" 误命中 "floating"/"loading"。
 */
export function fuzzyTermSubsequenceScore(needle: string, term: string): number {
  if (needle.length < 2 || needle.length > term.length) return 0
  let cursor = 0
  let consecutive = 0
  let maxConsecutive = 0
  for (let i = 0; i < term.length && cursor < needle.length; i += 1) {
    if (term.charCodeAt(i) === needle.charCodeAt(cursor)) {
      cursor += 1
      consecutive += 1
      if (consecutive > maxConsecutive) maxConsecutive = consecutive
    } else {
      consecutive = 0
    }
  }
  if (cursor < needle.length) return 0
  const startsWithFirst = term.charCodeAt(0) === needle.charCodeAt(0)
  if (ASCII_ONLY_PATTERN.test(needle)) {
    if (!startsWithFirst) return 0
    if (needle.length <= 4) {
      if (term.length - needle.length > 2) return 0
    } else if (maxConsecutive < 2 || needle.length * 2 < term.length) {
      return 0
    }
  } else if (term.length - needle.length > 4) {
    return 0
  }
  return Math.max(
    1,
    14 + maxConsecutive * 4 + (startsWithFirst ? 4 : 0) - Math.min(10, Math.floor((term.length - needle.length) / 3)),
  )
}

/** 对单个加权字段计算单个 token 的最佳匹配分，0 表示未命中。 */
export function scoreTokenAgainstField(token: SearchToken, rawField: string, weight: number): number {
  if (!rawField) return 0
  const {lower, compact, terms} = getNormalizedField(rawField)
  if (!lower) return 0
  if (lower === token.raw || compact === token.compact) return weight + 60
  let best = 0
  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i]!
    if (term === token.compact) return weight + 54
    if (term.startsWith(token.compact)) {
      const score = weight + 34
      if (score > best) best = score
    }
  }
  if (lower.startsWith(token.raw) || compact.startsWith(token.compact)) {
    return weight + 38
  }
  if (best > 0) return best
  if (lower.includes(token.raw) || (token.compact.length >= 2 && compact.includes(token.compact))) {
    return weight + 18
  }
  for (let i = 0; i < terms.length; i += 1) {
    const fuzzy = fuzzyTermSubsequenceScore(token.compact, terms[i]!)
    if (fuzzy > 0) {
      const score = Math.max(1, fuzzy + Math.floor(weight / 4))
      if (score > best) best = score
    }
  }
  return best
}

/** 计算多词 token 与加权字段集合的总分；任一词未命中即返回 0。 */
export function scoreSearchFields(tokens: readonly SearchToken[], fields: readonly WeightedSearchField[]): number {
  if (tokens.length === 0) return 0
  let total = 0
  for (let t = 0; t < tokens.length; t += 1) {
    const token = tokens[t]!
    let best = 0
    for (let f = 0; f < fields.length; f += 1) {
      const field = fields[f]!
      const score = scoreTokenAgainstField(token, field.text, field.weight)
      if (score > best) best = score
    }
    if (best <= 0) return 0
    total += best
  }
  return total
}

/** 按匹配得分降序排列候选项，同分维持原序；支持语言恢复等置顶规则。 */
export function rankSearchEntries<T>(
  items: readonly T[],
  tokens: readonly SearchToken[],
  getFields: (item: T, index: number) => readonly WeightedSearchField[],
  pinFirst?: (item: T) => boolean,
): T[] {
  if (tokens.length === 0) return []
  const scored: Array<{item: T; pinned: boolean; score: number; index: number}> = []
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    const pinned = Boolean(pinFirst?.(item))
    const score = scoreSearchFields(tokens, getFields(item, i))
    if (pinned || score > 0) {
      scored.push({item, pinned, score, index: i})
    }
  }
  scored.sort((left, right) =>
    Number(right.pinned) - Number(left.pinned)
    || right.score - left.score
    || left.index - right.index,
  )
  return scored.map(entry => entry.item)
}
