/**
 * @file src/core/privacy/detect.ts
 * 文件职责：在本地识别文本中的结构化个人信息、凭据及用户指定的字面敏感词。
 * 主要内容：有界规则、卡号/身份证/IBAN 校验、带标签的密码与验证码识别，以及自定义词的 Aho-Corasick 单遍匹配；重叠区间取并集以避免部分泄漏。
 * 模块边界：不调用 NER 或云服务，不保存匹配文本，不接受用户正则；自由文本姓名/地址须用自定义词补充，不能把规则检测解释为完全识别。
 */
import {MAX_PRIVACY_MATCHES, MAX_PRIVACY_TEXT_LENGTH, normalizePrivacyTerms, PrivacyProtectionError,
    type PrivacyCategory, type PrivacyProtectionPolicy} from './policy';

export interface PrivacySpan {start: number; end: number; category: PrivacyCategory | 'custom'}
interface Rule {
    category: PrivacyCategory;
    pattern: RegExp;
    need: number;
    minDigits: number;
    minDots: number;
    anyOf?: readonly string[];
    validate?: (value: string) => boolean;
}

const NEED_AT = 1;
const NEED_PLUS = 2;
const NEED_DASH = 4;
const NEED_DOT = 8;
const NEED_DASH_OR_UNDER = 16;
const NEED_BE = 32;
const NEED_IBAN_PREFIX = 64;
const NEED_DELIM_PHONE = 128;
const NEED_DELIM_IDENTITY = 256;
const NEED_DELIM_PAYMENT = 512;
const NEED_DELIM_SECRET = 1024;
const NEED_DELIM_MNEMONIC = 2048;

// 各带标签规则在冒号/等号前的精确中文尾字与英文双字母后缀映射表，跳过普通中英文冒号的 5 条重正则。
const DELIM_CJK_BITS = new Map<number, number>([
    [0x8BDD, NEED_DELIM_PHONE], // 话
    [0x673A, NEED_DELIM_PHONE], // 机
    [0x53F7, NEED_DELIM_IDENTITY | NEED_DELIM_PAYMENT], // 号
    [0x8BC1, NEED_DELIM_IDENTITY], // 证
    [0x7167, NEED_DELIM_IDENTITY], // 照
    [0x5361, NEED_DELIM_PAYMENT], // 卡
    [0x7801, NEED_DELIM_SECRET], // 码
    [0x4EE4, NEED_DELIM_SECRET], // 令
    [0x94A5, NEED_DELIM_SECRET], // 钥
    [0x724C, NEED_DELIM_SECRET], // 牌
    [0x8BCD, NEED_DELIM_MNEMONIC], // 词
]);

const DELIM_ASCII_PAIR_BITS = new Map<number, number>([
    [0x6E65, NEED_DELIM_PHONE], // ne (phone)
    [0x656C, NEED_DELIM_PHONE], // el (tel)
    [0x7274, NEED_DELIM_IDENTITY], // rt (passport)
    [0x6964, NEED_DELIM_IDENTITY], // id (national id)
    [0x6E74, NEED_DELIM_PAYMENT], // nt (account)
    [0x6572, NEED_DELIM_PAYMENT], // er (number)
    [0x6E6F, NEED_DELIM_PAYMENT], // no (card no)
    [0x7264, NEED_DELIM_SECRET], // rd (password)
    [0x7764, NEED_DELIM_SECRET], // wd (passwd, pwd)
    [0x6579, NEED_DELIM_SECRET], // ey (api key)
    [0x656E, NEED_DELIM_SECRET], // en (token)
    [0x6574, NEED_DELIM_SECRET], // et (secret)
    [0x6465, NEED_DELIM_SECRET], // de (code)
    [0x7470, NEED_DELIM_SECRET], // tp (otp)
    [0x7365, NEED_DELIM_MNEMONIC], // se (seed phrase)
    [0x6963, NEED_DELIM_MNEMONIC], // ic (mnemonic)
]);

const NON_ASCII_WHITESPACE_CODES = new Set<number>([
    0x00A0, 0x1680,
    0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200A,
    0x2028, 0x2029, 0x202F, 0x205F,
]);

function classifyDelimiterLabel(scanned: string, delimIndex: number): number {
    for (let p = delimIndex - 1; p >= 0; p -= 1) {
        const prev = scanned.charCodeAt(p);
        if (prev <= 32 || prev === 34 || prev === 39 || (prev > 127 && NON_ASCII_WHITESPACE_CODES.has(prev))) continue;
        if (prev > 127) return DELIM_CJK_BITS.get(prev) ?? 0;
        if (p === 0) return 0;
        const pair = ((scanned.charCodeAt(p - 1) | 32) << 8) | (prev | 32);
        return DELIM_ASCII_PAIR_BITS.get(pair) ?? 0;
    }
    return 0;
}

const CATEGORY_BIT: Record<PrivacyCategory, number> = {
    email: 1,
    phone: 2,
    identity: 4,
    payment: 8,
    secret: 16,
    network: 32,
};

function luhn(value: string): boolean {
    const digits = value.replace(/\D/gu, '');
    if (digits.length < 13 || digits.length > 19 || /^(\d)\1+$/u.test(digits)) return false;
    // 信用卡号需要常见发卡前缀；不能把恰好通过校验的年份/普通编号串当作卡号。
    if (!/^[3-6]/u.test(digits) && !(digits.length === 16 && Number(digits.slice(0, 4)) >= 2221 && Number(digits.slice(0, 4)) <= 2720)) return false;
    let sum = 0;
    for (let index = digits.length - 1, alternate = false; index >= 0; index--, alternate = !alternate) {
        let digit = Number(digits[index]);
        if (alternate) {digit *= 2; if (digit > 9) digit -= 9;}
        sum += digit;
    }
    return sum % 10 === 0;
}

function chineseIdentity(value: string): boolean {
    const year = Number(value.slice(6, 10)), month = Number(value.slice(10, 12)), day = Number(value.slice(12, 14));
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return false;
    const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
    return '10X98765432'[weights.reduce((sum, weight, index) => sum + weight * Number(value[index]), 0) % 11] === value[17].toUpperCase();
}

function iban(value: string): boolean {
    const compact = value.replace(/ /gu, '').toUpperCase();
    // 调用规则已将紧凑长度限定为 15–34 字符。
    let remainder = 0;
    for (const char of compact.slice(4) + compact.slice(0, 4)) {
        for (const digit of /[A-Z]/u.test(char) ? String(char.charCodeAt(0) - 55) : char) remainder = (remainder * 10 + Number(digit)) % 97;
    }
    return remainder === 1;
}

// 固定、预编译且带长度界限的表达式；每次扫描重置 lastIndex，同步运行不会跨请求共享游标。
const rules: readonly Rule[] = [
    {category: 'email', need: NEED_AT | NEED_DOT, minDigits: 0, minDots: 1, pattern: /(?<![\p{L}\p{N}._%+\-])(?<value>[\p{L}\p{N}._%+\-]{1,64}@[\p{L}\p{N}\-]{1,63}(?:\.[\p{L}\p{N}\-]{1,63}){1,8})(?![\p{L}\p{N}_\-])/gu},
    {category: 'phone', need: 0, minDigits: 11, minDots: 0, pattern: /(?<!\d)(?<value>(?:\+?86[ -]?)?1[3-9]\d{9})(?!\d)/gu},
    {category: 'phone', need: NEED_PLUS, minDigits: 8, minDots: 0, pattern: /(?<![\w+])(?<value>\+\d(?:[ ()-]?\d){7,14})(?!\d)/gu},
    {category: 'phone', need: 0, minDigits: 10, minDots: 0, pattern: /(?<!\d)(?<value>\(?[2-9]\d{2}\)?[- .][2-9]\d{2}[- .]\d{4})(?!\d)/gu},
    {category: 'phone', need: NEED_DELIM_PHONE, minDigits: 2, minDots: 0, pattern: /(?:电话|手机|phone|tel)\s*[:：=]\s*(?<value>\+?\d[\d ()-]{5,24}\d)/giu},
    {category: 'identity', need: 0, minDigits: 17, minDots: 0, pattern: /(?<!\d)(?<value>[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx])(?!\d)/gu, validate: chineseIdentity},
    {category: 'identity', need: NEED_DASH, minDigits: 9, minDots: 0, pattern: /(?<!\d)(?<value>(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4})(?!\d)/gu},
    {category: 'identity', need: NEED_DELIM_IDENTITY, minDigits: 0, minDots: 0, pattern: /(?:身份证(?:号)?|护照(?:号)?|passport|national[ _-]?id)\s*[:：=]\s*(?<value>[A-Z0-9]{5,20})/giu},
    {category: 'payment', need: 0, minDigits: 13, minDots: 0, pattern: /(?<!\d)(?<value>\d(?:[ -]?\d){12,18})(?![ -]?\d)/gu, validate: luhn},
    {category: 'payment', need: NEED_IBAN_PREFIX, minDigits: 2, minDots: 0, pattern: /\b(?<value>[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30})\b/gu, validate: iban},
    {category: 'payment', need: NEED_DELIM_PAYMENT, minDigits: 2, minDots: 0, pattern: /(?:银行卡(?:号)?|银行账号|bank[ _-]?account|card[ _-]?(?:number|no))\s*[:：=]\s*(?<value>\d[\d -]{6,28}\d)/giu},
    {category: 'secret', need: NEED_DELIM_SECRET, minDigits: 0, minDots: 0, pattern: /(?:password|passwd|pwd|api[ _-]?key|(?:(?:access|refresh|auth)[ _-]?)token|secret|密码|口令|密钥|令牌|验证码|verification[ _-]?code|otp)["']?\s*[:：=]\s*(?:"(?<quoted>[^"\r\n]{1,1024})"|'(?<single>[^'\r\n]{1,1024})'|(?<value>[^\s"',;，；<>]{1,1024}))/giu},
    {category: 'secret', need: NEED_DASH_OR_UNDER, minDigits: 0, minDots: 0, pattern: /\b(?<value>(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9_\-]{16,256})\b/gu},
    {category: 'secret', need: 0, minDigits: 0, minDots: 0, anyOf: ['AKIA', 'ASIA'], pattern: /\b(?<value>(?:AKIA|ASIA)[A-Z0-9]{16})\b/gu},
    {category: 'secret', need: NEED_BE, minDigits: 0, minDots: 0, pattern: /\bBearer\s+(?<value>[A-Za-z0-9._~+\/-]{8,2048}=*)/giu},
    {category: 'secret', need: NEED_DOT, minDigits: 0, minDots: 2, anyOf: ['eyJ'], pattern: /\b(?<value>eyJ[A-Za-z0-9_\-]{4,2048}\.[A-Za-z0-9_\-]{4,4096}\.[A-Za-z0-9_\-]{4,1024})\b/gu},
    {category: 'secret', need: NEED_DELIM_MNEMONIC, minDigits: 0, minDots: 0, pattern: /(?:助记词|seed[ _-]?phrase|mnemonic)\s*[:：=]\s*(?<value>[a-z]{2,16}(?: [a-z]{2,16}){11,23})\b/giu},
    {category: 'network', need: NEED_DOT, minDigits: 4, minDots: 3, pattern: /(?<![\d.])(?<value>\d{1,3}(?:\.\d{1,3}){3})(?!\d|\.\d)/gu, validate: value => value.split('.').every(part => Number(part) <= 255)},
];

const pemBeginPattern = /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/gu;
const selectedRulesByMask = new Map<number, readonly Rule[]>();

function getSelectedRules(categories: readonly PrivacyCategory[]): {selectedRules: readonly Rule[]; hasSecret: boolean} {
    let mask = 0;
    for (let index = 0; index < categories.length; index++) {
        mask |= CATEGORY_BIT[categories[index]];
    }
    let selectedRules = selectedRulesByMask.get(mask);
    if (!selectedRules) {
        selectedRules = rules.filter(rule => (mask & CATEGORY_BIT[rule.category]) !== 0);
        selectedRulesByMask.set(mask, selectedRules);
    }
    return {selectedRules, hasSecret: (mask & CATEGORY_BIT.secret) !== 0};
}

interface TrieNode {next: Map<number, number>; singleCode: number; singleNext: number; fail: number; longest: number}
interface CompiledTrie {nodes: TrieNode[]; rootAscii: Int32Array; rootNonAsciiMask: Uint8Array}
interface CachedTrieEntry {frozen: boolean; snapshot: readonly string[]; trie: CompiledTrie | undefined}

const compiledTrieByInput = new WeakMap<readonly string[], CachedTrieEntry>();

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) {
        if (left[index] !== right[index]) return false;
    }
    return true;
}

function compileTerms(terms: readonly string[]): CompiledTrie {
    const nodes: TrieNode[] = [{next: new Map(), singleCode: -1, singleNext: 0, fail: 0, longest: 0}];
    for (const term of terms) {
        let state = 0;
        // 与 JS 字符串偏移一致，按 UTF-16 单元建立自动机，保留 emoji 的完整词条长度。
        for (let index = 0; index < term.length; index++) {
            const code = term.charCodeAt(index);
            let next = nodes[state].next.get(code);
            if (next === undefined) {next = nodes.length; nodes[state].next.set(code, next); nodes.push({next: new Map(), singleCode: -1, singleNext: 0, fail: 0, longest: 0});}
            state = next;
        }
        nodes[state].longest = term.length;
    }
    const queue = [...nodes[0].next.values()];
    for (let head = 0; head < queue.length; head++) {
        const state = queue[head];
        const stateNode = nodes[state];
        if (stateNode.next.size === 1) {
            const [singleCode, singleNext] = stateNode.next.entries().next().value!;
            stateNode.singleCode = singleCode;
            stateNode.singleNext = singleNext;
        }
        for (const [code, child] of stateNode.next) {
            let failure = stateNode.fail;
            while (failure && !nodes[failure].next.has(code)) failure = nodes[failure].fail;
            nodes[child].fail = nodes[failure].next.get(code) ?? 0;
            nodes[child].longest = Math.max(nodes[child].longest, nodes[nodes[child].fail].longest);
            queue.push(child);
        }
    }
    const rootAscii = new Int32Array(128);
    const rootNonAsciiMask = new Uint8Array(64);
    for (const [code, child] of nodes[0].next) {
        if (code < 128) rootAscii[code] = child;
        else rootNonAsciiMask[code & 63] = 1;
    }
    return {nodes, rootAscii, rootNonAsciiMask};
}

function getCompiledTrie(customTerms: readonly string[]): CompiledTrie | undefined {
    if (customTerms.length === 0) return undefined;
    const cached = compiledTrieByInput.get(customTerms);
    if (cached && (cached.frozen || sameStringList(customTerms, cached.snapshot))) return cached.trie;
    const terms = normalizePrivacyTerms(customTerms);
    const trie = terms.length ? compileTerms(terms) : undefined;
    const frozen = Object.isFrozen(customTerms);
    compiledTrieByInput.set(customTerms, {frozen, snapshot: frozen ? customTerms : [...customTerms], trie});
    return trie;
}

function analyzeScanned(scanned: string, abortOnNormalization: boolean): {features: number; digits: number; dots: number; needsNormalization: boolean} {
    let features = 0;
    let digits = 0;
    let dots = 0;
    const len = scanned.length;
    for (let index = 0; index < len; index++) {
        const code = scanned.charCodeAt(index);
        if (abortOnNormalization && code >= 0x200B
            && (code <= 0x200D || code === 0x3000 || (code >= 0xFF01 && code <= 0xFF5E) || code === 0xFEFF)) {
            return {features: 0, digits: 0, dots: 0, needsNormalization: true};
        }
        if (code >= 48 && code <= 57) digits += 1;
        else if (code === 46) {dots += 1; features |= NEED_DOT;}
        else if (code === 64) features |= NEED_AT;
        else if (code === 43) features |= NEED_PLUS;
        else if (code === 45) features |= NEED_DASH | NEED_DASH_OR_UNDER;
        else if (code === 95) features |= NEED_DASH_OR_UNDER;
        else if (code === 58 || code === 61) features |= classifyDelimiterLabel(scanned, index);
        else {
            if ((code | 32) === 98 && (scanned.charCodeAt(index + 1) | 32) === 101) features |= NEED_BE;
            if (code >= 65 && code <= 90) {
                const c1 = scanned.charCodeAt(index + 1);
                const c2 = scanned.charCodeAt(index + 2);
                const c3 = scanned.charCodeAt(index + 3);
                if (c1 >= 65 && c1 <= 90 && c2 >= 48 && c2 <= 57 && c3 >= 48 && c3 <= 57) {
                    features |= NEED_IBAN_PREFIX;
                }
            }
        }
    }
    return {features, digits, dots, needsNormalization: false};
}

function normalizePrivacyScanText(text: string): string {
    let output = '';
    let chunkStart = 0;
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code >= 0x200B && (code <= 0x200D || code === 0xFEFF)) {
            if (index > chunkStart) output += text.slice(chunkStart, index);
            chunkStart = index + 1;
        } else if (code >= 0xFF01 && code <= 0xFF5E) {
            if (index > chunkStart) output += text.slice(chunkStart, index);
            output += String.fromCharCode(code - 0xFEE0);
            chunkStart = index + 1;
        } else if (code === 0x3000) {
            if (index > chunkStart) output += text.slice(chunkStart, index);
            output += ' ';
            chunkStart = index + 1;
        }
    }
    return output + text.slice(chunkStart);
}

function buildNormalizationOffsets(text: string): number[] {
    const offsets: number[] = [];
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code >= 0x200B && code <= 0x200D || code === 0xFEFF) continue;
        offsets.push(index);
    }
    return offsets;
}

export function createPrivacyDetector(policy: PrivacyProtectionPolicy, customTerms: readonly string[] = []) {
    const {selectedRules, hasSecret} = getSelectedRules(policy.categories);
    const trie = getCompiledTrie(customTerms);
    return (text: string): PrivacySpan[] => {
        if (text.length > MAX_PRIVACY_TEXT_LENGTH) throw new PrivacyProtectionError('PRIVACY_CAPACITY_EXCEEDED');
        let scanned = text;
        let offsets: number[] | undefined;
        // 单遍融合扫描：常规文本一次完成规范化检测与特征位提取，仅含全角/零宽字符时分段切片归一，命中时再惰性建偏移表。
        let analysis = analyzeScanned(text, true);
        const normalized = analysis.needsNormalization;
        if (normalized) {
            scanned = normalizePrivacyScanText(text);
            analysis = analyzeScanned(scanned, false);
        }
        const {features, digits, dots} = analysis;
        const spans: PrivacySpan[] = [];
        const add = (start: number, end: number, category: PrivacySpan['category']) => {
            if (spans.length >= MAX_PRIVACY_MATCHES) throw new PrivacyProtectionError('PRIVACY_CAPACITY_EXCEEDED');
            spans.push({start, end, category});
        };
        const addScanned = (start: number, end: number, category: PrivacySpan['category']) => {
            if (normalized) {
                offsets ??= buildNormalizationOffsets(text);
                add(offsets[start]!, offsets[end - 1]! + 1, category);
            } else {
                add(start, end, category);
            }
        };
        for (const rule of selectedRules) {
            if ((rule.need & features) !== rule.need) continue;
            if (digits < rule.minDigits || dots < rule.minDots) continue;
            if (rule.anyOf && !rule.anyOf.some(token => scanned.includes(token))) continue;
            rule.pattern.lastIndex = 0;
            for (let match = rule.pattern.exec(scanned); match; match = rule.pattern.exec(scanned)) {
                const value = match.groups!.value ?? match.groups!.quoted ?? match.groups!.single;
                if (rule.validate && !rule.validate(value)) continue;
                const start = match.index + match[0].lastIndexOf(value);
                addScanned(start, start + value.length, rule.category);
            }
        }
        if (hasSecret && scanned.includes('-----BEGIN ')) {
            pemBeginPattern.lastIndex = 0;
            for (let match = pemBeginPattern.exec(scanned); match; match = pemBeginPattern.exec(scanned)) {
                const ending = match[0].replace('BEGIN', 'END');
                const end = scanned.indexOf(ending, pemBeginPattern.lastIndex);
                const stop = end < 0 ? scanned.length : end + ending.length;
                addScanned(match.index, stop, 'secret');
                pemBeginPattern.lastIndex = stop;
            }
        }
        if (trie) {
            const {nodes, rootAscii, rootNonAsciiMask} = trie;
            const rootNext = nodes[0].next;
            let state = 0;
            for (let index = 0; index < text.length; index++) {
                const code = text.charCodeAt(index);
                if (state === 0) {
                    if (code < 128) state = rootAscii[code];
                    else if (rootNonAsciiMask[code & 63]) state = rootNext.get(code) ?? 0;
                } else {
                    let cur = nodes[state];
                    let next = cur.singleCode >= 0
                        ? (code === cur.singleCode ? cur.singleNext : undefined)
                        : cur.next.get(code);
                    while (next === undefined) {
                        state = cur.fail;
                        if (state === 0) {
                            next = code < 128
                                ? rootAscii[code]
                                : (rootNonAsciiMask[code & 63] ? rootNext.get(code) ?? 0 : 0);
                            break;
                        }
                        cur = nodes[state];
                        next = cur.singleCode >= 0
                            ? (code === cur.singleCode ? cur.singleNext : undefined)
                            : cur.next.get(code);
                    }
                    state = next;
                }
                const length = nodes[state].longest;
                if (length) add(index + 1 - length, index + 1, 'custom');
            }
        }
        if (spans.length <= 1) return spans;
        spans.sort((a, b) => a.start - b.start || b.end - a.end);
        const merged: PrivacySpan[] = [];
        for (const span of spans) {
            const previous = merged.at(-1);
            if (previous && span.start < previous.end) previous.end = Math.max(previous.end, span.end);
            else merged.push({...span});
        }
        return merged;
    };
}
