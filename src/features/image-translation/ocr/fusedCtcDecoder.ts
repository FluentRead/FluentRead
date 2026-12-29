/**
 * @file src/features/image-translation/ocr/fusedCtcDecoder.ts
 * 文件职责：单遍扫描 CTC logits 同步完成 greedy argmax 解码、空格分数捕获、gap 注入与空格歧义判定，消除对 18,710 类输出的重复全量遍历。
 * 主要内容：实现 `alignCtcDictionary` 兼容 18,710 类 CJK 字典与 438 类英文字典；实现 `decodeFusedCtcRow` 在单次类别循环内产出文本、平均置信度、字符归一化位置、`indices/spaces` 追踪张量、`gapPositions` 以及懒加载门控标记 `hasSpaceAmbiguity`，使重型像素空白观察器仅在存在疑似漏空格或启发式注入空格时触发。
 * 模块边界：纯数值解码模块，不读写像素、不依赖 `ppu-paddle-ocr` 私有代码或 `services/` 模块；不修改输入 Float32Array，遇到非有限值时将 `trace.validSteps` 归零以阻止下游信任损坏追踪。
 */

export const FUSED_CTC_CJK_PATTERN = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/u;
export const FUSED_CTC_DEFAULT_SPACE_THRESHOLD = 0.001;
const GAP_QUANTA_SAME_CLASS = 2.5;
const GAP_QUANTA_CROSS_CLASS = 1.5;
const FULLWIDTH_OFFSET = 65248;
const UNK_TOKEN = '<unk>';
const FLAG_CHAR = 0;
const FLAG_ARGMAX_SPACE = 1;
const FLAG_RECOVERY_SPACE = 2;
const FLAG_INJECTED_SPACE = 3;
const ASCII_ALNUM_PATTERN = /^[A-Za-z0-9]$/u;

export interface FusedCtcDecodeOptions {
    readonly spaceRecovery?: boolean;
    readonly spaceThreshold?: number;
    readonly ambiguitySpaceFloor?: number;
}

export interface FusedCtcGapPosition {
    /** 紧跟在哪个非空字符之后（1-based 非空字符计数）。 */
    readonly afterCharIndex: number;
    /** 间隙对应的归一化水平中心位置 `[0, 1]`。 */
    readonly position: number;
    /** 间隙区间内观测到的最大 CTC 空格分数。 */
    readonly maxSpaceProb: number;
    /** 是否为几何间距启发式注入的空格（而非显式空格类或漏空格候选）。 */
    readonly injectedGap: boolean;
}

export interface FusedCtcTrace {
    readonly indices: Uint32Array;
    readonly spaces: Float32Array;
    readonly validSteps: number;
}

export interface FusedCtcDecodedRow {
    readonly text: string;
    readonly confidence: number;
    readonly positions: number[];
    readonly hasSpaceAmbiguity: boolean;
    readonly gapPositions: FusedCtcGapPosition[];
    readonly trace: FusedCtcTrace;
}

function charClass(ch: string): number {
    if (/\p{L}/u.test(ch)) return 0;
    if (/\p{N}/u.test(ch)) return 1;
    return 2;
}

/** 将字典条目对齐至模型输出类别数，统一兼容 18,710 类 CJK 字典与 438 类英文字典。 */
export function alignCtcDictionary(charactersDictionary: readonly string[], numClasses: number): readonly string[] {
    if (charactersDictionary.length === numClasses) return charactersDictionary;
    let end = charactersDictionary.length;
    while (end > 0 && charactersDictionary[end - 1] === '') end--;
    const entries = charactersDictionary.slice(0, end);
    if (entries.length === numClasses) return entries;
    const aligned = ['', ...(entries[0] === '' ? entries.slice(1) : entries)];
    if (aligned.length === numClasses - 1) aligned.push('');
    return aligned;
}

function maxSpaceInRange(
    indices: Uint32Array,
    spaces: Float32Array,
    start: number,
    end: number,
    requireBlank: boolean,
): {maxSpaceProb: number; hasBlank: boolean} {
    let maxSpaceProb = 0;
    let hasBlank = false;
    for (let t = start; t <= end; t++) {
        const isBlank = indices[t] === 0;
        if (isBlank) hasBlank = true;
        if ((!requireBlank || isBlank) && spaces[t] > maxSpaceProb) {
            maxSpaceProb = spaces[t];
        }
    }
    return {maxSpaceProb, hasBlank};
}

/** 单遍扫描 `[sequenceLength, numClasses]` 行切片，同时完成 CTC 解码、空格分数追踪与空格歧义标注。 */
export function decodeFusedCtcRow(
    logits: Float32Array,
    rowOffset: number,
    sequenceLength: number,
    numClasses: number,
    dictionary: readonly string[],
    options: FusedCtcDecodeOptions = {},
): FusedCtcDecodedRow {
    const dict = alignCtcDictionary(dictionary, numClasses);
    const dictLen = dict.length;
    if (sequenceLength <= 0 || numClasses <= 0 || dictLen === 0) {
        return {
            text: '',
            confidence: 0,
            positions: [],
            hasSpaceAmbiguity: false,
            gapPositions: [],
            trace: {indices: new Uint32Array(0), spaces: new Float32Array(0), validSteps: 0},
        };
    }

    const spaceRecovery = options.spaceRecovery ?? false;
    const spaceThreshold = options.spaceThreshold ?? FUSED_CTC_DEFAULT_SPACE_THRESHOLD;
    const ambiguitySpaceFloor = options.ambiguitySpaceFloor ?? FUSED_CTC_DEFAULT_SPACE_THRESHOLD;
    const lastDictIndex = dictLen - 1;
    const hasSpaceSlot = lastDictIndex < numClasses;
    const indices = new Uint32Array(sequenceLength);
    const spaces = new Float32Array(sequenceLength);

    const emitted: string[] = [];
    const positions: number[] = [];
    const emittedSteps: number[] = [];
    const emittedFlags: number[] = [];
    let lastCharIndex = -1;
    let confidenceSum = 0;
    let confidenceCount = 0;
    let allFinite = true;

    for (let t = 0; t < sequenceLength; t++) {
        const base = rowOffset + t * numClasses;
        const blank = logits[base];
        const spaceProb = hasSpaceSlot ? logits[base + lastDictIndex] : 0;
        let maxProb = blank;
        let maxIndex = 0;
        for (let c = 1; c < numClasses; c++) {
            const prob = logits[base + c];
            if (prob > maxProb) {
                maxProb = prob;
                maxIndex = c;
            }
        }
        if (!Number.isFinite(blank) || !Number.isFinite(spaceProb) || !Number.isFinite(maxProb)) {
            allFinite = false;
        }
        indices[t] = maxIndex;
        spaces[t] = spaceProb;

        if (maxIndex === 0 || maxIndex === lastCharIndex) {
            lastCharIndex = maxIndex;
            continue;
        }
        if (maxIndex < dictLen) {
            if (spaceRecovery && maxIndex !== lastDictIndex && spaceProb > spaceThreshold && emitted[emitted.length - 1] !== ' ') {
                emitted.push(' ');
                positions.push((t + 0.5) / sequenceLength);
                emittedSteps.push(-1);
                emittedFlags.push(FLAG_RECOVERY_SPACE);
            }
            const char = dict[maxIndex];
            if (maxIndex === lastDictIndex) {
                if (char !== UNK_TOKEN) {
                    emitted.push(' ');
                    confidenceSum += maxProb;
                    confidenceCount++;
                    positions.push((t + 0.5) / sequenceLength);
                    emittedSteps.push(t);
                    emittedFlags.push(FLAG_ARGMAX_SPACE);
                }
            } else {
                emitted.push(char);
                confidenceSum += maxProb;
                confidenceCount++;
                positions.push((t + 0.5) / sequenceLength);
                emittedSteps.push(t);
                emittedFlags.push(FLAG_CHAR);
            }
        }
        lastCharIndex = maxIndex;
    }

    if (emitted.length >= 4) {
        const deltas: number[] = [];
        for (let i = 1; i < positions.length; i++) deltas.push(positions[i] - positions[i - 1]);
        deltas.sort((a, b) => a - b);
        const median = deltas[deltas.length >> 1];
        if (median > 0) {
            const quantum = deltas.find(d => d > 0) as number;
            for (let i = emitted.length - 1; i >= 1; i--) {
                const prev = positions[i - 1];
                const curr = positions[i];
                const k = charClass(emitted[i]) === charClass(emitted[i - 1]) ? GAP_QUANTA_SAME_CLASS : GAP_QUANTA_CROSS_CLASS;
                if (curr - prev > median + k * quantum && emitted[i] !== ' ' && emitted[i - 1] !== ' ' && emitted[i] !== emitted[i - 1]) {
                    emitted.splice(i, 0, ' ');
                    positions.splice(i, 0, (prev + curr) / 2);
                    emittedSteps.splice(i, 0, -1);
                    emittedFlags.splice(i, 0, FLAG_INJECTED_SPACE);
                }
            }
        }
    }

    for (let i = emitted.length - 1; i >= 1; i--) {
        if (emitted[i] === ' ' && emitted[i - 1] === ' ') {
            emitted.splice(i, 1);
            positions.splice(i, 1);
            emittedSteps.splice(i, 1);
            emittedFlags.splice(i, 1);
        }
    }

    const joined = emitted.join('');
    if (!FUSED_CTC_CJK_PATTERN.test(joined)) {
        for (let i = 0; i < emitted.length; i++) {
            const code = emitted[i].charCodeAt(0);
            if (code >= 65281 && code <= 65374) emitted[i] = String.fromCodePoint(code - FULLWIDTH_OFFSET);
        }
    }

    const gapPositions: FusedCtcGapPosition[] = [];
    let charCount = 0;
    let prevChar = '';
    let prevCharStep = -1;
    let prevEmittedIndex = -1;
    let sawSpace = false;
    let sawInjected = false;
    let injectedPos = 0;
    for (let i = 0; i < emitted.length; i++) {
        const token = emitted[i];
        if (token === ' ') {
            if (emittedFlags[i] === FLAG_INJECTED_SPACE) {
                sawInjected = true;
                injectedPos = positions[i];
            }
            sawSpace = true;
            continue;
        }
        const currStep = emittedSteps[i];
        if (charCount > 0) {
            if (sawInjected) {
                const {maxSpaceProb} = maxSpaceInRange(indices, spaces, prevCharStep, currStep, false);
                gapPositions.push({
                    afterCharIndex: charCount,
                    position: injectedPos,
                    maxSpaceProb,
                    injectedGap: true,
                });
            } else if (!sawSpace && ASCII_ALNUM_PATTERN.test(prevChar) && ASCII_ALNUM_PATTERN.test(token)
                && currStep > prevCharStep + 1) {
                const {maxSpaceProb, hasBlank} = maxSpaceInRange(indices, spaces, prevCharStep + 1, currStep - 1, true);
                if (hasBlank && maxSpaceProb > ambiguitySpaceFloor) {
                    gapPositions.push({
                        afterCharIndex: charCount,
                        position: (positions[prevEmittedIndex] + positions[i]) / 2,
                        maxSpaceProb,
                        injectedGap: false,
                    });
                }
            }
        }
        prevChar = token;
        prevCharStep = currStep;
        prevEmittedIndex = i;
        charCount++;
        sawSpace = false;
        sawInjected = false;
    }

    return {
        text: emitted.join(''),
        confidence: confidenceCount > 0 ? confidenceSum / confidenceCount : 0,
        positions,
        hasSpaceAmbiguity: gapPositions.length > 0,
        gapPositions,
        trace: {
            indices,
            spaces,
            validSteps: allFinite ? sequenceLength : 0,
        },
    };
}

/** 从图内 ArgMax/ReduceMax/Gather 输出的紧凑 `[B, T]` 向量直接解码 CTC 行，语义与 decodeFusedCtcRow 完全一致。 */
export function decodeCompactCtcRow(
    argmaxRow: ArrayLike<number | bigint>,
    maxProbRow: Float32Array,
    spaceProbRow: Float32Array,
    rowOffset: number,
    sequenceLength: number,
    numClasses: number,
    dictionary: readonly string[],
    options: FusedCtcDecodeOptions = {},
): FusedCtcDecodedRow {
    const dict = alignCtcDictionary(dictionary, numClasses);
    const dictLen = dict.length;
    if (sequenceLength <= 0 || numClasses <= 0 || dictLen === 0) {
        return {
            text: '',
            confidence: 0,
            positions: [],
            hasSpaceAmbiguity: false,
            gapPositions: [],
            trace: {indices: new Uint32Array(0), spaces: new Float32Array(0), validSteps: 0},
        };
    }
    const spaceRecovery = options.spaceRecovery ?? false;
    const spaceThreshold = options.spaceThreshold ?? FUSED_CTC_DEFAULT_SPACE_THRESHOLD;
    const ambiguitySpaceFloor = options.ambiguitySpaceFloor ?? FUSED_CTC_DEFAULT_SPACE_THRESHOLD;
    const lastDictIndex = dictLen - 1;
    const indices = new Uint32Array(sequenceLength);
    const spaces = new Float32Array(sequenceLength);
    const emitted: string[] = [];
    const positions: number[] = [];
    const emittedSteps: number[] = [];
    const emittedFlags: number[] = [];
    let lastCharIndex = -1;
    let confidenceSum = 0;
    let confidenceCount = 0;
    let allFinite = true;
    for (let t = 0; t < sequenceLength; t++) {
        const idx = rowOffset + t;
        const maxIndex = Number(argmaxRow[idx]);
        const maxProb = maxProbRow[idx];
        const spaceProb = spaceProbRow[idx];
        if (!Number.isFinite(maxIndex) || !Number.isFinite(maxProb) || !Number.isFinite(spaceProb)) {
            allFinite = false;
        }
        indices[t] = maxIndex;
        spaces[t] = spaceProb;
        if (maxIndex === 0 || maxIndex === lastCharIndex) {
            lastCharIndex = maxIndex;
            continue;
        }
        if (maxIndex < dictLen) {
            if (spaceRecovery && maxIndex !== lastDictIndex && spaceProb > spaceThreshold && emitted[emitted.length - 1] !== ' ') {
                emitted.push(' ');
                positions.push((t + 0.5) / sequenceLength);
                emittedSteps.push(-1);
                emittedFlags.push(FLAG_RECOVERY_SPACE);
            }
            const char = dict[maxIndex];
            if (maxIndex === lastDictIndex) {
                if (char !== UNK_TOKEN) {
                    emitted.push(' ');
                    confidenceSum += maxProb;
                    confidenceCount++;
                    positions.push((t + 0.5) / sequenceLength);
                    emittedSteps.push(t);
                    emittedFlags.push(FLAG_ARGMAX_SPACE);
                }
            } else {
                emitted.push(char);
                confidenceSum += maxProb;
                confidenceCount++;
                positions.push((t + 0.5) / sequenceLength);
                emittedSteps.push(t);
                emittedFlags.push(FLAG_CHAR);
            }
        }
        lastCharIndex = maxIndex;
    }
    if (emitted.length >= 4) {
        const deltas: number[] = [];
        for (let i = 1; i < positions.length; i++) deltas.push(positions[i] - positions[i - 1]);
        deltas.sort((a, b) => a - b);
        const median = deltas[deltas.length >> 1];
        if (median > 0) {
            const quantum = deltas.find(d => d > 0) as number;
            for (let i = emitted.length - 1; i >= 1; i--) {
                const prev = positions[i - 1];
                const curr = positions[i];
                const k = charClass(emitted[i]) === charClass(emitted[i - 1]) ? GAP_QUANTA_SAME_CLASS : GAP_QUANTA_CROSS_CLASS;
                if (curr - prev > median + k * quantum && emitted[i] !== ' ' && emitted[i - 1] !== ' ' && emitted[i] !== emitted[i - 1]) {
                    emitted.splice(i, 0, ' ');
                    positions.splice(i, 0, (prev + curr) / 2);
                    emittedSteps.splice(i, 0, -1);
                    emittedFlags.splice(i, 0, FLAG_INJECTED_SPACE);
                }
            }
        }
    }
    for (let i = emitted.length - 1; i >= 1; i--) {
        if (emitted[i] === ' ' && emitted[i - 1] === ' ') {
            emitted.splice(i, 1);
            positions.splice(i, 1);
            emittedSteps.splice(i, 1);
            emittedFlags.splice(i, 1);
        }
    }
    const joined = emitted.join('');
    if (!FUSED_CTC_CJK_PATTERN.test(joined)) {
        for (let i = 0; i < emitted.length; i++) {
            const code = emitted[i].charCodeAt(0);
            if (code >= 65281 && code <= 65374) emitted[i] = String.fromCodePoint(code - FULLWIDTH_OFFSET);
        }
    }
    const gapPositions: FusedCtcGapPosition[] = [];
    let charCount = 0;
    let prevChar = '';
    let prevCharStep = -1;
    let prevEmittedIndex = -1;
    let sawSpace = false;
    let sawInjected = false;
    let injectedPos = 0;
    for (let i = 0; i < emitted.length; i++) {
        const token = emitted[i];
        if (token === ' ') {
            if (emittedFlags[i] === FLAG_INJECTED_SPACE) {
                sawInjected = true;
                injectedPos = positions[i];
            }
            sawSpace = true;
            continue;
        }
        const currStep = emittedSteps[i];
        if (charCount > 0) {
            if (sawInjected) {
                const {maxSpaceProb} = maxSpaceInRange(indices, spaces, prevCharStep, currStep, false);
                gapPositions.push({afterCharIndex: charCount, position: injectedPos, maxSpaceProb, injectedGap: true});
            } else if (!sawSpace && ASCII_ALNUM_PATTERN.test(prevChar) && ASCII_ALNUM_PATTERN.test(token) && currStep > prevCharStep + 1) {
                const {maxSpaceProb, hasBlank} = maxSpaceInRange(indices, spaces, prevCharStep + 1, currStep - 1, true);
                if (hasBlank && maxSpaceProb > ambiguitySpaceFloor) {
                    gapPositions.push({afterCharIndex: charCount, position: (positions[prevEmittedIndex] + positions[i]) / 2, maxSpaceProb, injectedGap: false});
                }
            }
        }
        prevChar = token;
        prevCharStep = currStep;
        prevEmittedIndex = i;
        charCount++;
        sawSpace = false;
        sawInjected = false;
    }
    return {
        text: emitted.join(''),
        confidence: confidenceCount > 0 ? confidenceSum / confidenceCount : 0,
        positions,
        hasSpaceAmbiguity: gapPositions.length > 0,
        gapPositions,
        trace: {indices, spaces, validSteps: allFinite ? sequenceLength : 0},
    };
}
