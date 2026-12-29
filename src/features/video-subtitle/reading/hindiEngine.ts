/**
 * @file src/features/video-subtitle/reading/hindiEngine.ts
 * 文件职责：以静态 TypeScript 执行 gomanize 1.2.1 的印地语读音规则，替代携带 Go 运行时的 WASM。
 * 主要内容：忠实保留原版字素解析、辅音串、分阶段规则、词典优先、默认/学习型 schwa 双候选与字节级四元组排序；仅适配当前 lexicon:true、rerank:true 选项。
 * 模块边界：纯文本算法，只接收已校验数据字符串；不联网、不访问缓存或 DOM，不执行下载内容。
 * 来源：移植 budhash/gomanize commit 3e519d5cfb689c2444545396e4cfab24d3a2d84a（MIT，Copyright (c) 2023-2026 Budhaditya (budhash@gmail.com)）。
 * 具体来源和完整授权见 public/third-party-notices/reading-annotation-NOTICE.md 与 reading-gomanize-MIT.txt；Dakshina 派生数据另按 CC BY-SA 4.0 授权。
 */

type Kind = 'consonant' | 'conjunct' | 'vowel' | 'modifier' | 'number' | 'symbol';
interface SymbolInfo {kind: Kind; roman: string; matra?: boolean; halant?: boolean}
interface Unit {text: string; runes: string[]; start: number; kind: Kind; roman: string; matra: boolean; afterHalant: boolean; schwa: 0 | 1 | 2; run?: Run; runIndex: number}
interface Run {units: Unit[]; deletedAt: number}
interface Word {original: string; runes: string[]; units: Unit[]; firstConsonant: number; lastConsonant: number; lastVowelUnit: number}
interface TreeNode {leaf?: number; f?: string; v?: string; yes?: TreeNode; no?: TreeNode}
export interface HindiEngineData {lexiconTsv: string; romanNgramsTsv: string; schwaTreeJson: string}

const UTF8_ENCODER = new TextEncoder();
const WORD_CACHE_LIMIT = 2048;
const symbols: Record<string, SymbolInfo> = Object.create(null);
function add(kind: Kind, values: Record<string, string>, matra = false): void {
  for (const [text, roman] of Object.entries(values)) symbols[text] = {kind, roman, matra};
}
add('modifier', {'ँ':'n','ं':'n','ः':'h'});
add('vowel', {'ऄ':'a','अ':'a','आ':'aa','इ':'i','ई':'i','उ':'u','ऊ':'u','ऋ':'ri','ऌ':'l','ऍ':'æ','ऎ':'e','ए':'e','ऐ':'ai','ऑ':'o','ऒ':'o','ओ':'o','औ':'au','ॠ':'ri','ॡ':'ll'});
add('consonant', {'क':'k','ख':'kh','ग':'g','घ':'gh','ङ':'n','च':'ch','छ':'chh','ज':'j','झ':'jh','ञ':'ny','ट':'t','ठ':'th','ड':'d','ढ':'dh','ण':'n','त':'t','थ':'th','द':'d','ध':'dh','न':'n','ऩ':'nh','प':'p','फ':'f','ब':'b','भ':'bh','म':'m','य':'y','र':'r','ऱ':'rh','ल':'l','ळ':'l','ऴ':'lh','व':'v','श':'sh','ष':'sh','स':'s','ह':'h','ॐ':'om','क़':'q','ख़':'kh','ग़':'gh','ज़':'z','ड़':'d','ढ़':'dh','फ़':'f','य़':'yh'});
add('symbol', {'़':'','ऽ':''});
add('vowel', {'ा':'a','ि':'i','ी':'i','ु':'u','ू':'u','ृ':'ri','ॄ':'ri','ॅ':'æ','ॆ':'e','े':'e','ै':'ai','ॉ':'o','ॊ':'o','ो':'o','ौ':'au','ॢ':'l','ॣ':'ll'}, true);
symbols['्'] = {kind:'symbol', roman:'', halant:true};
add('conjunct', {'ज्ञ':'gy'});
add('number', Object.fromEntries(Array.from('०१२३४५६७८९', (c, i) => [c, String(i)])));
for (const [pre, base] of Object.entries({'क़':'क','ख़':'ख','ग़':'ग','ज़':'ज','ड़':'ड','ढ़':'ढ','फ़':'फ','य़':'य'})) symbols[pre] = symbols[base + '़'];
for (const [pre, base] of Object.entries({'ऩ':'न','ऱ':'र','ऴ':'ळ'})) symbols[base + '़'] = symbols[pre];
const consonants = new Set(Array.from('कखगघङचछजझञटठडढणतथदधनपफबभमयरलवशषसहळ'));
const modelMatras = new Set(Array.from('ािीुूृेैोौंःँॉ'));
const SEMIVOWELS = new Set(['र', 'य', 'व']);
const V_AFTER_HALANT_PREV = new Set(['s', 'sh', 'd', 'kh']);
const V_LA_NEXT = new Set(['ल', 'ळ']);
const V_EXCLUDED_MATRAS = new Set(['ि', 'ी', 'े', 'ै']);
const NASAL_LABIALS = new Set(['p', 'b', 'bh', 'm', 'ph']);
const SHORT_A_VOWELS = new Set(['अ', 'ऄ']);
const WORD_SPLIT_RE = /[^\p{White_Space}\p{P}]+/gu;
const FORMAT_CHAR_RE = /\p{Cf}/gu;
const DIGITS_RE = /^[0-9]+$/u;
const isConsonant = (unit: Unit | undefined): unit is Unit & {kind: 'consonant' | 'conjunct'} => unit?.kind === 'consonant' || unit?.kind === 'conjunct';
const isText = (unit: Unit | undefined, text: string) => unit?.text === text;

function parse(input: string): Word {
  const original = input.replace(FORMAT_CHAR_RE, '');
  const runes = Array.from(original), units: Unit[] = [];
  let firstConsonant = runes.length;
  let lastConsonant = -1;
  for (let i = 0; i < runes.length; i += 1) {
    if (consonants.has(runes[i])) {
      if (i < firstConsonant) firstConsonant = i;
      lastConsonant = i;
    }
  }
  let afterHalant = false;
  let lastVowelUnit = -1;
  for (let pos = 0; pos < runes.length;) {
    let text = runes[pos];
    let unitRunes: string[];
    if (text === 'ज' && runes[pos + 1] === '्' && runes[pos + 2] === 'ञ') {
      text = 'ज्ञ';
      unitRunes = ['ज', '्', 'ञ'];
    } else if (runes[pos + 1] === '़' && symbols[text + '़']) {
      text += '़';
      unitRunes = [runes[pos], '़'];
    } else {
      unitRunes = [text];
    }
    const info = symbols[text], length = unitRunes.length;
    if (info?.halant) {afterHalant = true; pos += length; continue;}
    const kind = info?.kind || 'symbol';
    if (kind === 'vowel') lastVowelUnit = units.length;
    units.push({text, runes:unitRunes, start:pos, kind, roman:info?.roman ?? text, matra:info?.matra === true,
      afterHalant, schwa:kind === 'consonant' || kind === 'conjunct' ? 0 : 1, runIndex:0});
    afterHalant = false; pos += length;
  }
  let run: Run | undefined;
  for (const unit of units) {
    if (isConsonant(unit)) {
      run ??= {units:[], deletedAt:-1}; unit.run = run; unit.runIndex = run.units.length; run.units.push(unit);
    } else run = undefined;
  }
  return {original, runes, units, firstConsonant, lastConsonant, lastVowelUnit};
}

function parseTree(source: string): TreeNode {
  const parsed: unknown = JSON.parse(source);
  if (!parsed || typeof parsed !== 'object' || !('tree' in parsed)) throw new Error('Hindi schwa data is invalid');
  let nodes = 0;
  const visit = (value: unknown, depth = 0): TreeNode => {
    if (!value || typeof value !== 'object' || ++nodes > 4096 || depth > 64) throw new Error('Hindi schwa tree is invalid');
    if ('leaf' in value && (value.leaf === 0 || value.leaf === 1)) return {leaf:value.leaf};
    if (!('f' in value) || !['cons','prev','next','next2','first','last'].includes(String(value.f))
      || !('v' in value) || typeof value.v !== 'string' || value.v.length > 8 || !('yes' in value) || !('no' in value)) throw new Error('Hindi schwa node is invalid');
    return {f:String(value.f), v:value.v, yes:visit(value.yes, depth + 1), no:visit(value.no, depth + 1)};
  };
  return visit(parsed.tree);
}

function modelDecision(word: Word, unit: Unit, tree: TreeNode): boolean | undefined {
  const {runes} = word, i = unit.start;
  if (!consonants.has(runes[i])) return undefined;
  let next = i + 1;
  if (runes[next] === '़') next++;
  if (runes[next] === '्' || modelMatras.has(runes[next])) return undefined;
  const cons = runes[i] + (runes[i + 1] === '़' ? '़' : '');
  const prev = runes[i - 1] ?? '^';
  const nextRune = runes[i + 1] ?? '$';
  const next2 = runes[i + 2] ?? '$';
  const first = word.firstConsonant < i ? '0' : '1';
  const last = word.lastConsonant >= next ? '0' : '1';
  let node: TreeNode | undefined = tree;
  while (node && node.leaf === undefined) {
    const f: string = node.f!;
    const val: string = f === 'cons' ? cons : f === 'prev' ? prev : f === 'next' ? nextRune : f === 'next2' ? next2 : f === 'first' ? first : last;
    node = val === node.v ? node.yes : node.no;
  }
  return node?.leaf !== 0;
}

function applySchwa(word: Word, tree: TreeNode, learned: boolean): void {
  const units = word.units;
  const lastIndex = units.length - 1;
  const decide = (unit: Unit, deleted: boolean) => {unit.schwa = deleted ? 2 : 1; if (deleted && unit.run) unit.run.deletedAt = unit.runIndex;};
  // The original engine runs each complete rule over the word before the next rule (scope*100 + priority).
  if (learned) for (let i = 0; i < units.length; i += 1) {
    const unit = units[i];
    if (isConsonant(unit) && unit.schwa === 0) {
      const deleted = modelDecision(word, unit, tree); if (deleted !== undefined) decide(unit, deleted);
    }
  }
  const lastUnit = units[lastIndex];
  if (isConsonant(lastUnit) && lastUnit.schwa === 0) {
    if (lastUnit.roman === 'gy' && lastIndex > 0) lastUnit.schwa = 1;
    else if (lastUnit.roman === 'y' && isText(units[lastIndex - 1], 'ी')) lastUnit.schwa = 1;
    else if (lastUnit.afterHalant && SEMIVOWELS.has(lastUnit.runes[0])) lastUnit.schwa = 1;
  }
  for (let i = 1; i < units.length; i += 1) {
    const unit = units[i], next = units[i + 1], after = units[i + 2];
    if (isConsonant(unit) && unit.schwa === 0 && !unit.afterHalant && unit.run && unit.run.deletedAt < 0
      && isConsonant(next) && after && (after.kind === 'vowel' || after.kind === 'modifier')) decide(unit, true);
  }
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i];
    const initialConjunct = i === 1 && units[0]?.kind === 'consonant' || i === 2 && units[0]?.kind === 'vowel'
      && units[1]?.kind === 'consonant' && units[0].runes.length === 1 && units[0].text >= 'अ' && units[0].text <= 'औ';
    if (isConsonant(unit) && unit.schwa === 0 && !(unit.afterHalant && initialConjunct) && unit.start === 1
      && (!unit.run || unit.run.deletedAt < 0) && isConsonant(units[i + 1]) && isConsonant(units[i + 2])
      && word.lastVowelUnit < i + 3) decide(unit, true);
  }
  for (let i = 1; i < units.length; i += 1) {
    const unit = units[i];
    if (isConsonant(unit) && unit.schwa === 0 && units[i - 1]?.kind === 'vowel'
      && !isText(units[i - 1], 'ा') && (!unit.run || unit.run.deletedAt < 0) && isConsonant(units[i + 1])
      && isConsonant(units[i + 2]) && !units[i + 2].afterHalant && i + 2 === lastIndex) decide(unit, true);
  }
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i];
    if (isConsonant(unit) && unit.schwa === 0) unit.schwa = i === lastIndex ? 2 : 1;
  }
}

function applySounds(word: Word): void {
  const units = word.units;
  const lastIndex = units.length - 1;
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i];
    if (unit.roman === 'f' && isText(unit, 'फ') && units[i + 1]?.kind === 'vowel' && isText(units[i + 1], 'ू')) unit.roman = 'ph';
  }
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i];
    if (unit.roman === 'v' && unit.afterHalant && V_AFTER_HALANT_PREV.has(units[i - 1]?.roman as string)) unit.roman = 'w';
  }
  if (units.length > 2 && units[0].roman === 'v' && units[1]?.kind === 'vowel' && isText(units[1], 'ा') && isConsonant(units[2]) && V_LA_NEXT.has(units[2].runes[0])) {
    units[0].roman = 'w';
  }
  for (let i = 1; i < units.length; i += 1) {
    const unit = units[i];
    if (unit.roman === 'v' && units[i + 1]?.kind === 'vowel' && units[i + 1].runes.length === 1
      && !V_EXCLUDED_MATRAS.has(units[i + 1].text) && !(units[i - 1]?.kind === 'vowel' && units[i - 2]?.runes[0] === 'व')) unit.roman = 'w';
  }
  for (let i = 1; i < units.length; i += 1) {
    const unit = units[i];
    if (unit.kind === 'vowel' && isText(unit, 'ए') && units[i - 1]?.kind === 'vowel' && isText(units[i - 1], 'ि')) unit.roman = 'ye';
  }
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i];
    if (unit.kind === 'vowel' && isText(unit, 'ा')) {
      const next = units[i + 1], after = units[i + 2];
      if (isConsonant(next) && i + 1 === lastIndex || next?.kind === 'modifier'
        && !(isText(next, 'ं') && isConsonant(after) && after.runes[0] === 'व')
        && (i + 1 === lastIndex || isConsonant(after) && i + 2 === lastIndex)) unit.roman = 'aa';
    }
  }
}

function applyRender(word: Word): void {
  const units = word.units, lastIndex = units.length - 1, last = units[lastIndex], before = units[lastIndex - 1];
  if (last?.kind === 'modifier' && isText(last, 'ं') && before?.kind === 'vowel' && isText(before, 'ा')) {
    let consCount = 0;
    for (let i = 0; i < units.length; i += 1) if (units[i].kind === 'consonant') consCount += 1;
    if (consCount <= 1) last.roman = '';
  }
  if (last?.kind === 'modifier' && isText(last, 'ँ') && word.original === 'माँ') last.roman = '';
  if (last?.kind === 'modifier' && isText(last, 'ं') && before?.kind === 'vowel' && isText(before, 'े')) last.roman = 'in';
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i];
    if (unit.kind === 'modifier' && isText(unit, 'ं') && isConsonant(units[i + 1]) && NASAL_LABIALS.has(units[i + 1].roman)) unit.roman = 'm';
  }
  for (let i = 1; i < units.length; i += 1) {
    const unit = units[i];
    if (unit.kind === 'modifier' && isText(unit, 'ं') && units[i - 1]?.kind === 'vowel' && isText(units[i - 1], 'ा')
      && isConsonant(units[i + 1]) && units[i + 1].runes[0] === 'व' && i + 1 === lastIndex) {unit.roman = 'on'; units[i + 1].roman = '';}
  }
}

function cloneParsedWord(source: Word): Word {
  const units: Unit[] = new Array(source.units.length);
  let currentRun: Run | undefined;
  let sourceRun: Run | undefined;
  for (let i = 0; i < source.units.length; i += 1) {
    const unit = source.units[i]!;
    let nextRun: Run | undefined;
    if (unit.run) {
      if (unit.run !== sourceRun) {
        sourceRun = unit.run;
        currentRun = {units: [], deletedAt: -1};
      }
      nextRun = currentRun;
    } else {
      sourceRun = undefined;
      currentRun = undefined;
    }
    const copy: Unit = {
      text: unit.text,
      runes: unit.runes,
      start: unit.start,
      kind: unit.kind,
      roman: unit.roman,
      matra: unit.matra,
      afterHalant: unit.afterHalant,
      schwa: unit.schwa,
      ...(nextRun ? {run: nextRun} : {}),
      runIndex: unit.runIndex,
    };
    if (nextRun) nextRun.units.push(copy);
    units[i] = copy;
  }
  return {
    original: source.original,
    runes: source.runes,
    units,
    firstConsonant: source.firstConsonant,
    lastConsonant: source.lastConsonant,
    lastVowelUnit: source.lastVowelUnit,
  };
}

function candidate(word: Word, tree: TreeNode, learned: boolean): string {
  applySchwa(word, tree, learned); applySounds(word); applyRender(word);
  let out = '';
  const {units} = word;
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i];
    if (!isConsonant(unit)) { out += unit.roman; continue; }
    const next = units[i + 1];
    if (next?.kind === 'vowel') out += unit.roman + (next.matra || SHORT_A_VOWELS.has(next.text) ? '' : 'a');
    else if (next?.afterHalant) out += unit.roman;
    else out += unit.roman + (unit.schwa === 2 ? '' : 'a');
  }
  return out;
}

const LOG_PENALTIES = [Math.log(1), Math.log(0.4), Math.log(0.4 * 0.4), Math.log(0.4 * 0.4 * 0.4)] as const;
const LOG_UNFOUND_PENALTY = Math.log(0.4 * 0.4 * 0.4 * 0.4);

function forEachTsvRow(source: string, visit: (key: string, value: string) => void): void {
  let start = 0;
  const len = source.length;
  while (start <= len) {
    let end = source.indexOf('\n', start);
    if (end < 0) end = len;
    let lineEnd = end;
    while (lineEnd > start && source.charCodeAt(lineEnd - 1) === 0x0d) lineEnd -= 1;
    const tab = source.indexOf('\t', start);
    if (tab > start && tab < lineEnd - 1) visit(source.slice(start, tab), source.slice(tab + 1, lineEnd));
    start = end + 1;
  }
}

function readTsv(source: string): Map<string, string> {
  const output = new Map<string, string>();
  forEachTsvRow(source, (key, value) => output.set(key, value));
  return output;
}

function toUtf8ByteString(text: string): string {
  let isAscii = true;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) >= 0x80) { isAscii = false; break; }
  }
  if (isAscii) return '^' + text.toLowerCase() + '$';
  // Go strings.ToLower performs simple Unicode casing (not the expanding İ -> i + combining-dot mapping).
  const lower = Array.from(text, char => char === 'İ' ? 'i' : char.toLowerCase()).join('');
  const encoded = UTF8_ENCODER.encode('^' + lower + '$');
  let out = '';
  for (let i = 0; i < encoded.length; i += 1) out += String.fromCharCode(encoded[i]);
  return out;
}

/** 将已通过 SHA-256 验证的纯数据解析为同步转换器；候选排序严格遵守原 Go 的 UTF-8 字节语义及平分保持首项。 */
export function createHindiEngine(data: HindiEngineData): (text: string) => string {
  const lexicon = readTsv(data.lexiconTsv), logCounts = new Map<string, number>(), tree = parseTree(data.schwaTreeJson);
  let total = 0;
  // 单遍解析 n-gram TSV 并预计算对数频次，避免初始化阶段分配临时 Map<string,string> 与运行时重复 Math.log。
  forEachTsvRow(data.romanNgramsTsv, (gram, count) => {
    if (DIGITS_RE.test(count)) {
      const numericCount = Number(count);
      if (numericCount > 0) {
        logCounts.set(gram, Math.log(numericCount));
        if (gram.length === 1 && gram.charCodeAt(0) < 0x80) total += numericCount;
      }
    }
  });
  if (!lexicon.size || !logCounts.size || !total) throw new Error('Hindi lexicon data is invalid');
  const logTotal = Math.log(total);
  const logTotalPlus1 = Math.log(total + 1);
  const score = (text: string) => {
    const bytes = toUtf8ByteString(text);
    let sum = 0;
    for (let i = 1; i < bytes.length; i++) {
      let found = false;
      for (let order = 4; order >= 1; order--) {
        const start = i - order + 1; if (start < 0) continue;
        const logDen = order === 1 ? logTotal : logCounts.get(bytes.slice(start, i));
        const logNum = logCounts.get(bytes.slice(start, i + 1));
        if (logDen !== undefined && logNum !== undefined) {
          sum += LOG_PENALTIES[4 - order]! + logNum - logDen;
          found = true;
          break;
        }
      }
      if (!found) sum += LOG_UNFOUND_PENALTY - logTotalPlus1;
    }
    return sum / (bytes.length - 1);
  };
  const wordCache = new Map<string, string>();
  const romanizeWord = (word: string) => {
    const known = lexicon.get(word); if (known !== undefined) return known;
    const cached = wordCache.get(word); if (cached !== undefined) return cached;
    const parsed = parse(word);
    const first = candidate(cloneParsedWord(parsed), tree, false);
    const second = candidate(parsed, tree, true);
    const chosen = second !== first && score(second) > score(first) ? second : first;
    if (wordCache.size >= WORD_CACHE_LIMIT) wordCache.delete(wordCache.keys().next().value!);
    wordCache.set(word, chosen);
    return chosen;
  };
  return text => text.replace(WORD_SPLIT_RE, romanizeWord);
}
