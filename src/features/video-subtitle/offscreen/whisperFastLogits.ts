/**
 * @file src/features/video-subtitle/offscreen/whisperFastLogits.ts
 * 文件职责：为 Transformers.js Whisper 解码热路径提供零分配等价 logits 处理器与实时短周期重复中断判据。
 * 主要内容：实现基于 logsumexp 恒等式的 FastWhisperTimestampLogitsProcessor、增量 BigInt 打包键 FastNoRepeatNGramLogitsProcessor、幂等可恢复的 model._get_logits_processor 挂载器，以及排除时间戳 token 的短周期死循环停止判据。
 * 模块边界：不导入 Transformers.js 运行时、不修改库原型，仅通过鸭子类型适配已安装的 Whisper logits processor 实例，未知处理器保持原样透传。
 */

const TOKEN_BITS = 20n;
const MAX_PACKED_TOKEN = 1 << 20;
const DEFAULT_MAX_SHORT_PERIOD_LOOPS = 5;
const DEFAULT_MIN_TOKENS_BEFORE_CHECK = 24;
const DEFAULT_WHISPER_TIMESTAMP_BEGIN = 50_364;
const MAX_SHORT_PERIOD = 12;

type TokenId = number | bigint;
type TokenRow = ArrayLike<TokenId>;

interface LogitsRowLike {
  data: Float32Array;
}

interface LogitsTensorLike {
  [index: number]: LogitsRowLike;
}

interface LogitsProcessorListLike {
  processors?: unknown[];
}

interface StockTimestampProcessorLike {
  constructor?: { name?: string };
  eos_token_id: number;
  no_timestamps_token_id: number;
  timestamp_begin: number;
  begin_index: number;
  max_initial_timestamp_index: number | null;
}

interface StockNoRepeatProcessorLike {
  constructor?: { name?: string };
  no_repeat_ngram_size: number;
}

interface HookableModelLike {
  _get_logits_processor?: (...args: unknown[]) => unknown;
}

type CallableInstance<F extends (...args: never[]) => unknown> = F & { _call: F };

// Minimal local counterpart to transformers.js Callable so processors are directly invocable
// via both `proc(inputIds, logits)` and `proc._call(inputIds, logits)` with zero library imports.
class CallableBase {
  constructor() {
    const closure = function (this: unknown, ...args: unknown[]) {
      return (closure as unknown as { _call: (...inner: unknown[]) => unknown })._call(...args);
    };
    return Object.setPrototypeOf(closure, new.target.prototype);
  }
}

export interface WhisperTimestampLogitsConfig {
  eos_token_id: number | number[];
  no_timestamps_token_id: number;
  max_initial_timestamp_index?: number | null;
}

/**
 * 与 stock WhisperTimeStampLogitsProcessor 比特等价的零分配处理器。
 * 用 `logsumexp(logits[timestampBegin:]) > max(logits[:timestampBegin])` 替代全词表 log_softmax，
 * 将每步 ~53,366 次 Math.exp 降到 <=1,501 次且零 Float32Array 分配。
 */
export class FastWhisperTimestampLogitsProcessor extends CallableBase {
  eos_token_id: number;
  no_timestamps_token_id: number;
  timestamp_begin: number;
  begin_index: number;
  max_initial_timestamp_index: number | null;

  constructor(generateConfig: WhisperTimestampLogitsConfig, initTokens: readonly TokenId[]) {
    super();
    this.eos_token_id = Array.isArray(generateConfig.eos_token_id)
      ? generateConfig.eos_token_id[0]!
      : generateConfig.eos_token_id;
    this.no_timestamps_token_id = generateConfig.no_timestamps_token_id;
    this.timestamp_begin = this.no_timestamps_token_id + 1;
    this.begin_index = initTokens.length;
    if (initTokens.length > 0 && Number(initTokens[initTokens.length - 1]) === this.no_timestamps_token_id) {
      this.begin_index -= 1;
    }
    this.max_initial_timestamp_index = generateConfig.max_initial_timestamp_index ?? null;
  }

  _call(inputIds: readonly TokenRow[], logits: LogitsTensorLike): LogitsTensorLike {
    const tsBegin = this.timestamp_begin;
    const noTsId = this.no_timestamps_token_id;
    const eosId = this.eos_token_id;
    const beginIndex = this.begin_index;

    for (let i = 0; i < inputIds.length; i += 1) {
      const row = inputIds[i]!;
      const data = logits[i]!.data;

      // Always suppress <|notimestamps|>.
      data[noTsId] = -Infinity;

      if (row.length === beginIndex) {
        // Matches stock transformers@4.2.0: early continue skips max_initial_timestamp_index.
        data.fill(-Infinity, 0, tsBegin);
        continue;
      }

      const seqLen = row.length - beginIndex;
      const lastWasTimestamp = seqLen >= 1 && Number(row[row.length - 1]) >= tsBegin;
      const penultimateWasTimestamp = seqLen < 2 || Number(row[row.length - 2]) >= tsBegin;

      if (lastWasTimestamp) {
        if (penultimateWasTimestamp) {
          data.fill(-Infinity, tsBegin);
        } else {
          data.fill(-Infinity, 0, eosId);
        }
      }

      // Check logsumexp(data[tsBegin:]) > max(data[:tsBegin]) without allocating logprobs.
      let maxText = -Infinity;
      for (let j = 0; j < tsBegin; j += 1) {
        const value = data[j]!;
        if (value > maxText) maxText = value;
      }

      let maxTs = -Infinity;
      for (let j = tsBegin; j < data.length; j += 1) {
        const value = data[j]!;
        if (value > maxTs) maxTs = value;
      }

      if (maxTs > -Infinity) {
        let maskText = maxTs > maxText;
        if (!maskText) {
          const tsCount = data.length - tsBegin;
          if (maxText - maxTs <= Math.log(tsCount) + 1e-6) {
            let sumExp = 0;
            for (let j = tsBegin; j < data.length; j += 1) {
              const value = data[j]!;
              if (value > -Infinity) sumExp += Math.exp(value - maxTs);
            }
            maskText = Math.log(sumExp) > maxText - maxTs;
          }
        }
        if (maskText) {
          data.fill(-Infinity, 0, tsBegin);
        }
      }
    }

    return logits;
  }
}

export interface FastWhisperTimestampLogitsProcessorCallable
  extends FastWhisperTimestampLogitsProcessor,
    CallableInstance<(inputIds: readonly TokenRow[], logits: LogitsTensorLike) => LogitsTensorLike> {}

interface NGramBatchState {
  tokens: number[];
  packed: boolean;
  packedPrefixMask: bigint;
  currentPackedKey: bigint;
  packedMap: Map<bigint, number[]>;
  stringMap: Map<string, number[]>;
  singletonSet: Set<number>;
}

function appendUnique(map: Map<bigint, number[]>, key: bigint, token: number): void {
  const existing = map.get(key);
  if (!existing) {
    map.set(key, [token]);
    return;
  }
  if (!existing.includes(token)) existing.push(token);
}

function appendUniqueString(map: Map<string, number[]>, key: string, token: number): void {
  const existing = map.get(key);
  if (!existing) {
    map.set(key, [token]);
    return;
  }
  if (!existing.includes(token)) existing.push(token);
}

function buildStringPrefixKey(tokens: readonly number[], endExclusive: number, prefixLen: number): string {
  return tokens.slice(endExclusive - prefixLen, endExclusive).join(',');
}

function isPackableToken(token: number): boolean {
  return Number.isInteger(token) && token >= 0 && token < MAX_PACKED_TOKEN;
}

function createNGramBatchState(mask: bigint): NGramBatchState {
  return {
    tokens: [],
    packed: true,
    packedPrefixMask: mask,
    currentPackedKey: 0n,
    packedMap: new Map(),
    stringMap: new Map(),
    singletonSet: new Set(),
  };
}

function rebuildStringMap(state: NGramBatchState, prefixLen: number): void {
  state.packed = false;
  state.stringMap.clear();
  const tokens = state.tokens;
  for (let end = prefixLen; end < tokens.length; end += 1) {
    const key = buildStringPrefixKey(tokens, end, prefixLen);
    appendUniqueString(state.stringMap, key, tokens[end]!);
  }
}

function canExtendState(state: NGramBatchState, row: TokenRow): boolean {
  if (row.length < state.tokens.length) return false;
  for (let i = 0; i < state.tokens.length; i += 1) {
    if (Number(row[i]) !== state.tokens[i]) return false;
  }
  return true;
}

function advanceNGramState(state: NGramBatchState, row: TokenRow, ngramSize: number): void {
  const prefixLen = ngramSize - 1;
  const start = state.tokens.length;
  for (let idx = start; idx < row.length; idx += 1) {
    const token = Number(row[idx]);
    state.tokens.push(token);
    if (prefixLen === 0) {
      state.singletonSet.add(token);
      continue;
    }
    if (state.packed && !isPackableToken(token)) {
      rebuildStringMap(state, prefixLen);
      continue;
    }
    if (idx < prefixLen) {
      if (state.packed) {
        state.currentPackedKey = (state.currentPackedKey << TOKEN_BITS) | BigInt(token);
      }
      continue;
    }
    if (state.packed) {
      appendUnique(state.packedMap, state.currentPackedKey, token);
      state.currentPackedKey = ((state.currentPackedKey << TOKEN_BITS) & state.packedPrefixMask) | BigInt(token);
    } else {
      const key = buildStringPrefixKey(state.tokens, idx, prefixLen);
      appendUniqueString(state.stringMap, key, token);
    }
  }
}

/**
 * 与 stock NoRepeatNGramLogitsProcessor 比特等价的增量 O(1)/步处理器。
 * 词表 ID < 2^20 时使用无碰撞 BigInt 滚动位打包键（零 JSON.stringify）；序列回退或提示变化时自动重建。
 */
export class FastNoRepeatNGramLogitsProcessor extends CallableBase {
  no_repeat_ngram_size: number;
  private batchStates: NGramBatchState[] = [];
  private readonly packedPrefixMask: bigint;

  constructor(noRepeatNgramSize: number) {
    super();
    this.no_repeat_ngram_size = noRepeatNgramSize;
    const prefixLen = Math.max(0, noRepeatNgramSize - 1);
    this.packedPrefixMask = prefixLen > 0 ? (1n << (BigInt(prefixLen) * TOKEN_BITS)) - 1n : 0n;
  }

  _call(inputIds: readonly TokenRow[], logits: LogitsTensorLike): LogitsTensorLike {
    const n = this.no_repeat_ngram_size;
    if (!Number.isInteger(n) || n <= 0) return logits;
    const prefixLen = n - 1;

    if (this.batchStates.length !== inputIds.length) {
      this.batchStates = [];
    }

    for (let i = 0; i < inputIds.length; i += 1) {
      const row = inputIds[i]!;
      const data = logits[i]!.data;
      let state = this.batchStates[i];
      if (!state || !canExtendState(state, row)) {
        state = createNGramBatchState(this.packedPrefixMask);
        this.batchStates[i] = state;
      }
      advanceNGramState(state, row, n);

      if (prefixLen === 0) {
        for (const banned of state.singletonSet) data[banned] = -Infinity;
        continue;
      }
      if (row.length < prefixLen) continue;

      const banned = state.packed
        ? state.packedMap.get(state.currentPackedKey)
        : state.stringMap.get(buildStringPrefixKey(state.tokens, state.tokens.length, prefixLen));
      if (!banned) continue;
      for (let j = 0; j < banned.length; j += 1) {
        data[banned[j]!] = -Infinity;
      }
    }

    return logits;
  }
}

function isStockTimestampProcessor(value: unknown): value is StockTimestampProcessorLike {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
  const candidate = value as Partial<StockTimestampProcessorLike>;
  return candidate.constructor?.name === 'WhisperTimeStampLogitsProcessor'
    && typeof candidate.timestamp_begin === 'number'
    && typeof candidate.no_timestamps_token_id === 'number'
    && typeof candidate.eos_token_id === 'number'
    && typeof candidate.begin_index === 'number';
}

function isStockNoRepeatProcessor(value: unknown): value is StockNoRepeatProcessorLike {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
  const candidate = value as Partial<StockNoRepeatProcessorLike>;
  return candidate.constructor?.name === 'NoRepeatNGramLogitsProcessor'
    && typeof candidate.no_repeat_ngram_size === 'number';
}

const activeModelHooks = new WeakSet<object>();

/**
 * 幂等地挂钩 `model._get_logits_processor`，将 stock WhisperTimeStampLogitsProcessor 与
 * NoRepeatNGramLogitsProcessor 替换为零分配/增量版本，保留其余处理器不变。
 */
export function installFastWhisperLogitsProcessors(model: unknown): () => void {
  if (!model || (typeof model !== 'object' && typeof model !== 'function')) return () => {};
  const target = model as HookableModelLike;
  const original = target._get_logits_processor;
  if (typeof original !== 'function' || activeModelHooks.has(target)) return () => {};

  const descriptor = Object.getOwnPropertyDescriptor(target, '_get_logits_processor');
  if ((descriptor && !descriptor.configurable) || (!descriptor && !Object.isExtensible(target))) {
    return () => {};
  }

  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    const result = original.apply(this, args);
    const list = result as LogitsProcessorListLike | null;
    if (!list || !Array.isArray(list.processors)) return result;

    for (let i = 0; i < list.processors.length; i += 1) {
      const processor = list.processors[i];
      if (isStockTimestampProcessor(processor)) {
        const fast = new FastWhisperTimestampLogitsProcessor(
          {
            eos_token_id: processor.eos_token_id,
            no_timestamps_token_id: processor.no_timestamps_token_id,
            max_initial_timestamp_index: processor.max_initial_timestamp_index ?? null,
          },
          [],
        );
        fast.begin_index = processor.begin_index;
        fast.timestamp_begin = processor.timestamp_begin;
        list.processors[i] = fast;
      } else if (isStockNoRepeatProcessor(processor)) {
        list.processors[i] = new FastNoRepeatNGramLogitsProcessor(processor.no_repeat_ngram_size);
      }
    }
    return result;
  };

  Object.defineProperty(target, '_get_logits_processor', {
    configurable: true,
    writable: true,
    enumerable: descriptor?.enumerable ?? false,
    value: wrapped,
  });
  activeModelHooks.add(target);

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    activeModelHooks.delete(target);
    if (descriptor) Object.defineProperty(target, '_get_logits_processor', descriptor);
    else delete target._get_logits_processor;
  };
}

export interface LiveRepetitionStoppingOptions {
  maxShortPeriodLoops?: number;
  minTokensBeforeCheck?: number;
  eosTokenId?: number;
  timestampBegin?: number;
}

export interface LiveRepetitionStoppingCriteria {
  (inputIds: readonly TokenRow[], scores?: unknown): boolean[];
  _call(inputIds: readonly TokenRow[], scores?: unknown): boolean[];
  interrupted: boolean;
  reason: string;
  reset(): void;
}

/**
 * 在解码过程中实时检测短周期（period 1..12）连续重复死循环，
 * 排除 Whisper 时间戳 token，避免正常字幕时间戳误触发。
 */
export function createLiveRepetitionStoppingCriteria(
  options?: LiveRepetitionStoppingOptions,
): LiveRepetitionStoppingCriteria {
  const maxLoops = Math.max(2, options?.maxShortPeriodLoops ?? DEFAULT_MAX_SHORT_PERIOD_LOOPS);
  const minTokens = Math.max(1, options?.minTokensBeforeCheck ?? DEFAULT_MIN_TOKENS_BEFORE_CHECK);
  const eosTokenId = options?.eosTokenId;
  const timestampBegin = options?.timestampBegin ?? DEFAULT_WHISPER_TIMESTAMP_BEGIN;
  const maxTailLen = MAX_SHORT_PERIOD * maxLoops;

  const evaluate = (inputIds: readonly TokenRow[]): boolean[] => {
    const stopped = new Array<boolean>(inputIds.length).fill(false);
    for (let b = 0; b < inputIds.length; b += 1) {
      const row = inputIds[b]!;
      if (row.length < minTokens) continue;
      if (eosTokenId !== undefined && Number(row[row.length - 1]) === eosTokenId) continue;

      const tail: number[] = [];
      for (let idx = row.length - 1; idx >= 0 && tail.length < maxTailLen; idx -= 1) {
        const token = Number(row[idx]);
        if (token >= timestampBegin) continue;
        tail.push(token);
      }

      for (let period = 1; period <= MAX_SHORT_PERIOD; period += 1) {
        const required = period * maxLoops;
        if (tail.length < required) break;
        const limit = required - period;
        let matched = true;
        for (let offset = 0; offset < limit; offset += 1) {
          if (tail[offset] !== tail[offset + period]) {
            matched = false;
            break;
          }
        }
        if (matched) {
          criteria.interrupted = true;
          criteria.reason = `short-period-loop:period=${period},repeats=${maxLoops}`;
          stopped[b] = true;
          break;
        }
      }
    }
    return stopped;
  };

  const criteria = ((inputIds: readonly TokenRow[]) => evaluate(inputIds)) as LiveRepetitionStoppingCriteria;
  criteria._call = evaluate;
  criteria.interrupted = false;
  criteria.reason = '';
  criteria.reset = () => {
    criteria.interrupted = false;
    criteria.reason = '';
  };
  return criteria;
}
