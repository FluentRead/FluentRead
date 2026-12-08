/**
 * @file src/features/vocabulary/domain/expressionMatcher.ts
 * 文件职责：以统一的词界、排印与规范化规则定位阅读和学习中的真实表达。
 * 主要内容：编译多模式索引与根/单边 ASCII 跳转表，按需交付最长不重叠匹配与工作检查点，保留组合字符和 UTF16 原文坐标；同步 ASCII 文本走零正则、零生成器的扁平环形缓冲快路径，含非 ASCII 字符或分帧阅读时无缝走流式 Unicode 路径。
 * 模块边界：不读取词书模型、网页、存储或配置；收藏快照和学习语境各自使用本模块，不形成领域模型的运行时循环依赖。
 */
export interface ExpressionTerm {id: string; term: string}
export interface ExpressionMatch {entryId: string; start: number; end: number}
interface SymbolSpan {symbol: string; start: number; end: number}
interface Terminal {entryId: string; length: number}
interface TrieNode {
  next: Map<string, number>;
  fail: number;
  output: Terminal[];
  link: number;
  singleAsciiCode: number;
  singleAsciiNext: number;
}
export interface ExpressionIndex {nodes: TrieNode[]; maxTermLength: number; rootAscii: Int32Array}
interface PendingMatch extends ExpressionMatch {order: number}

const ASCII_NORM = new Uint8Array(128);
const ASCII_WORD = new Uint8Array(128);
const ASCII_CHAR: string[] = new Array(128);
for (let code = 0; code < 128; code += 1) {
  const norm = code >= 65 && code <= 90 ? code + 32 : (code === 32 || (code >= 9 && code <= 13)) ? 32 : code;
  ASCII_NORM[code] = norm;
  ASCII_CHAR[code] = String.fromCharCode(code);
  ASCII_WORD[code] = (norm >= 97 && norm <= 122) || (norm >= 48 && norm <= 57) || norm === 39 || norm === 45 ? 1 : 0;
}

const COMBINING_CLUSTER = /\P{M}\p{M}*|\p{M}+/guy;
const CURLY_APOSTROPHE = /[’‘]/gu;
const UNICODE_DASH = /[‐‑‒–—]/gu;
const WHITESPACE_CHAR = /\s/u;
const WORD_CHAR_RE = /[\p{L}\p{M}\p{N}'-]/u;
const CONTINUOUS_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const TERM_WORD_RE = /[\p{L}\p{N}]/u;

const node = (): TrieNode => ({next: new Map(), fail: 0, output: [], link: 0, singleAsciiCode: -2, singleAsciiNext: 0});

function nextAsciiState(nodes: readonly TrieNode[], rootAscii: Int32Array, state: number, code: number): number {
  while (state !== 0) {
    const current = nodes[state];
    if (current.singleAsciiCode === code) return current.singleAsciiNext;
    if (current.singleAsciiCode === -1) {
      const hit = current.next.get(ASCII_CHAR[code]);
      if (hit !== undefined) return hit;
    }
    state = current.fail;
  }
  return rootAscii[code];
}

/** 规范化时保留每个字符在原文中的区间；大小写扩展与组合字符不会造成 Range 偏移。 */
function* symbols(text: string): Generator<SymbolSpan | undefined> {
  const len = text.length;
  let space: SymbolSpan | undefined;
  let pos = 0;
  while (pos < len) {
    const rawCode = text.charCodeAt(pos);
    if (rawCode < 128 && (pos + 1 >= len || text.charCodeAt(pos + 1) < 0x0300)) {
      const norm = ASCII_NORM[rawCode];
      const start = pos;
      pos += 1;
      if (norm === 32 && space) {space.end = pos; yield undefined; continue;}
      const span = {symbol: ASCII_CHAR[norm], start, end: pos};
      space = norm === 32 ? span : undefined;
      yield span;
      continue;
    }
    COMBINING_CLUSTER.lastIndex = pos;
    const part = COMBINING_CLUSTER.exec(text)!;
    const start = part.index;
    pos = COMBINING_CLUSTER.lastIndex;
    const normalized = part[0].normalize('NFC').toLowerCase().replace(CURLY_APOSTROPHE, "'").replace(UNICODE_DASH, '-');
    for (const character of normalized) {
      const symbol = WHITESPACE_CHAR.test(character) ? ' ' : character;
      if (symbol === ' ' && space) {space.end = pos; yield undefined; continue;}
      const span = {symbol, start, end: pos};
      space = symbol === ' ' ? span : undefined;
      yield span;
    }
  }
}

/** 编译收藏索引；重复表达保留列表中优先的收藏，不把整本词书逐项扫描每一段。 */
export function createExpressionIndex(entries: readonly ExpressionTerm[]): ExpressionIndex {
  const nodes: TrieNode[] = [node()];
  let maxTermLength = 0;
  for (const entry of entries) {
    const trimmed = entry.term.trim();
    if (!trimmed || !TERM_WORD_RE.test(trimmed)) continue;
    const term: SymbolSpan[] = [];
    for (const span of symbols(trimmed.normalize('NFC'))) if (span) term.push(span);
    maxTermLength = Math.max(maxTermLength, term.length);
    let state = 0;
    for (const {symbol} of term) {
      let next = nodes[state].next.get(symbol);
      if (next === undefined) { next = nodes.length; nodes[state].next.set(symbol, next); nodes.push(node()); }
      state = next;
    }
    if (!nodes[state].output.length) {
      nodes[state].output.push({entryId: entry.id, length: term.length});
    }
  }
  const rootAscii = new Int32Array(128);
  for (const [symbol, next] of nodes[0].next) {
    const code = symbol.charCodeAt(0);
    if (code < 128) rootAscii[code] = next;
  }
  const queue = [...nodes[0].next.values()];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const state = queue[cursor];
    const current = nodes[state];
    if (current.next.size === 1) {
      const [onlySymbol, onlyNext] = current.next.entries().next().value!;
      const onlyCode = onlySymbol.charCodeAt(0);
      if (onlyCode < 128) {
        current.singleAsciiCode = onlyCode;
        current.singleAsciiNext = onlyNext;
      } else {
        current.singleAsciiCode = -1;
      }
    } else if (current.next.size > 1) {
      current.singleAsciiCode = -1;
    }
    for (const [symbol, next] of current.next) {
      queue.push(next);
      let fallback = current.fail;
      while (fallback && !nodes[fallback].next.has(symbol)) fallback = nodes[fallback].fail;
      nodes[next].fail = nodes[fallback].next.get(symbol) ?? 0;
      const parent = nodes[next].fail;
      nodes[next].link = nodes[parent].output.length ? parent : nodes[parent].link;
    }
  }
  return {nodes, maxTermLength, rootAscii};
}

function wordCharacter(symbol: string): boolean {
  const code = symbol.charCodeAt(0);
  if (code < 128) return ASCII_WORD[code] === 1;
  // 汉字与假名允许在连续原文中匹配；有空格词界的语言不匹配词内子串。
  return WORD_CHAR_RE.test(symbol) && !CONTINUOUS_CJK_RE.test(symbol);
}

/** undefined 是可让出执行权的工作检查点；表达只在更长的同起点候选已不可能出现时交付。 */
export function* iterateExpressionMatches(text: string, index: ExpressionIndex): Generator<ExpressionMatch | undefined> {
  const {nodes, rootAscii} = index;
  if (nodes.length === 1) return;
  const capacity = index.maxTermLength + 1;
  const input: SymbolSpan[] = new Array(capacity);
  const pending: Array<PendingMatch | undefined> = new Array(capacity);
  const iterator = symbols(text);
  let current = iterator.next();
  let next = current;
  let state = 0;
  let cursor = -1; let front = 0; let order = 0; let end = -1;
  let pendingCount = 0;
  let best: PendingMatch | undefined;
  let ticks = 0;
  try {
    while (!current.done || front <= cursor) {
      if (!current.done) {
        // 当前 span 总来自首次读取或已经跳过工作检查点的前瞻。
        const span = current.value!;
        cursor += 1; input[cursor % capacity] = span; next = iterator.next();
        while (!next.done && !next.value) {
          if ((++ticks & 15) === 0) yield undefined;
          next = iterator.next();
        }
        const symbol = span.symbol;
        const symbolCode = symbol.charCodeAt(0);
        if (symbolCode < 128) {
          state = nextAsciiState(nodes, rootAscii, state, symbolCode);
        } else {
          while (state && !nodes[state].next.has(symbol)) state = nodes[state].fail;
          state = nodes[state].next.get(symbol) ?? 0;
        }
        for (let outputState = state; outputState; outputState = nodes[outputState].link) {
          for (const output of nodes[outputState].output) {
            const start = cursor - output.length + 1;
            const first = input[start % capacity];
            if (wordCharacter(first.symbol) && start > 0 && wordCharacter(input[(start - 1) % capacity].symbol)) continue;
            if (wordCharacter(symbol) && !next.done && wordCharacter(next.value!.symbol)) continue;
            const candidate = {entryId: output.entryId, start: first.start, end: span.end, order: order++};
            const slot = start % capacity;
            const prior = pending[slot];
            if (!prior) {pending[slot] = candidate; pendingCount += 1;}
            else if (candidate.end > prior.end) pending[slot] = candidate;
          }
        }
      }
      // 后续匹配最早只能从此窗口之后开始；环形空间只跟最长收藏有关。
      const safe = current.done ? cursor : cursor - index.maxTermLength + 1;
      if (pendingCount === 0 && !best) {
        if (front <= safe) front = safe + 1;
      } else {
        while (front <= safe) {
          const slot = front % capacity;
          const candidate = pending[slot];
          if (candidate) {
            pending[slot] = undefined;
            pendingCount -= 1;
            if (!best || candidate.end > best.end || (candidate.end === best.end && candidate.order < best.order)) best = candidate;
          }
          front += 1;
          const possibleStart = front <= cursor ? input[front % capacity].start : next.done ? Infinity : next.value!.start;
          if (best && possibleStart > best.start) {
            if (best.start >= end) {end = best.end; yield {entryId: best.entryId, start: best.start, end: best.end};}
            best = undefined;
          }
        }
      }
      if (current.done) break;
      if ((++ticks & 15) === 0) yield undefined;
      current = next;
    }
  } finally {iterator.return(undefined);}
}

/** 同步纯 ASCII 扁平环形缓冲快路径；遇到任意非 ASCII 码元立即返回 undefined 回退到完整 Unicode 流。 */
function matchExpressionsAscii(text: string, index: ExpressionIndex, limit: number): ExpressionMatch[] | undefined {
  const len = text.length;
  const {nodes, rootAscii, maxTermLength} = index;
  const capacity = maxTermLength + 1;
  const ringStart = new Int32Array(capacity);
  const ringWord = new Uint8Array(capacity);
  const pending: Array<ExpressionMatch | undefined> = new Array(capacity);
  const matches: ExpressionMatch[] = [];
  let state = 0;
  let cursor = -1;
  let front = 0;
  let end = -1;
  let pendingCount = 0;

  const flushUpTo = (limitFront: number): boolean => {
    while (front <= limitFront) {
      const slot = front % capacity;
      const candidate = pending[slot];
      front += 1;
      if (!candidate) continue;
      pending[slot] = undefined;
      pendingCount -= 1;
      if (candidate.start >= end) {
        end = candidate.end;
        matches.push(candidate);
        if (matches.length >= limit) return true;
      }
    }
    return false;
  };

  for (let pos = 0; pos < len; pos += 1) {
    const rawCode = text.charCodeAt(pos);
    if (rawCode >= 128) return undefined;
    const code = ASCII_NORM[rawCode];
    const spanStart = pos;
    let spanEnd = pos + 1;
    let nextCode = -1;
    if (code === 32) {
      while (spanEnd < len) {
        const ws = text.charCodeAt(spanEnd);
        if (ws >= 128) return undefined;
        const wsNorm = ASCII_NORM[ws];
        if (wsNorm !== 32) {nextCode = wsNorm; break;}
        spanEnd += 1;
      }
      pos = spanEnd - 1;
    } else if (spanEnd < len) {
      const peek = text.charCodeAt(spanEnd);
      if (peek >= 128) return undefined;
      nextCode = ASCII_NORM[peek];
    }

    cursor += 1;
    const cursorSlot = cursor % capacity;
    const isWord = ASCII_WORD[code];
    ringStart[cursorSlot] = spanStart;
    ringWord[cursorSlot] = isWord;

    state = nextAsciiState(nodes, rootAscii, state, code);
    if (state !== 0 && (nodes[state].output.length > 0 || nodes[state].link !== 0)) {
      const rightBlocked = isWord === 1 && nextCode >= 0 && ASCII_WORD[nextCode] === 1;
      if (!rightBlocked) {
        for (let outputState = state; outputState !== 0; outputState = nodes[outputState].link) {
          const outputs = nodes[outputState].output;
          for (let i = 0; i < outputs.length; i += 1) {
            const output = outputs[i];
            const start = cursor - output.length + 1;
            const startSlot = start % capacity;
            if (ringWord[startSlot] === 1 && start > 0 && ringWord[(start - 1) % capacity] === 1) continue;
            if (!pending[startSlot]) pendingCount += 1;
            pending[startSlot] = {entryId: output.entryId, start: ringStart[startSlot], end: spanEnd};
          }
        }
      }
    }

    const safe = cursor - maxTermLength + 1;
    if (pendingCount === 0) {
      if (front <= safe) front = safe + 1;
    } else if (flushUpTo(safe)) {
      return matches;
    }
  }

  if (pendingCount > 0) flushUpTo(cursor);
  return matches;
}

/** 返回不重叠的最长完整表达；上限达到时关闭迭代器，不规范化、缓存或排序余下原文。 */
export function matchExpressions(text: string, index: ExpressionIndex, limit = 300): ExpressionMatch[] {
  if (limit <= 0 || index.nodes.length === 1) return [];
  const asciiMatches = matchExpressionsAscii(text, index, limit);
  if (asciiMatches !== undefined) return asciiMatches;
  const matches: ExpressionMatch[] = [];
  for (const match of iterateExpressionMatches(text, index)) {
    if (!match) continue;
    matches.push(match);
    if (matches.length >= limit) break;
  }
  return matches;
}
