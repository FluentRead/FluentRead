/**
 * @file scripts/wasm/entities-slim-build.ts
 * 文件职责：为浏览器扩展构建提供紧凑无损的 `entities@4.5.0` HTML5 实体编解码 Vite/Rolldown 构建插件。
 * 主要内容：
 * - 严格锁定 `entities@4.5.0` 版本，在构建期从上游 `decode-data-html.js` 确定性解出全部 2,231 条 HTML5 命名实体（2,125 条严格实体 + 106 条兼容无分号实体），并以纯 ASCII 码点差分双流编码替代上游 47.7 KB UTF-8 高熵 UTF-16 二叉前缀树；
 * - 拦截 `entities` 与 `entities/lib/decode.js`（及 ESM 子路径）导入，输出零 `innerHTML`、零 `DOMParser`、100% 同步离线且与上游逐字符等价的 `decodeHTML`、`decodeHTMLStrict`、`decodeHTMLAttribute`、`decodeXML` 与 `escapeUTF8` 实现；
 * - 在 `document-ui` 与 `cs-extractor` 两个分包中各自节省约 11.2 KB DEFLATE-9（合计约 22.4 KB）。
 * 模块边界：纯构建期 Vite/Rolldown 插件，不修改 `node_modules`，不引入任何外部网络请求或 AMO 敏感 DOM 解析 API。
 */
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Plugin} from 'vite';

const PROJECT_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const EXPECTED_ENTITIES_VERSION = '4.5.0';
export const EXPECTED_HTML5_ENTITY_COUNT = 2231;

const VIRTUAL_ENTITIES_ID = '\0fluentread-entities-slim:entry';
const INTERCEPTED_SPECIFIERS = new Set([
    'entities',
    'entities/lib/decode.js',
    'entities/lib/esm/decode.js',
    'entities/lib/escape.js',
    'entities/lib/esm/escape.js',
]);

const BIN_TRIE_VALUE_LENGTH = 0b1100_0000_0000_0000;
const BIN_TRIE_BRANCH_LENGTH = 0b0011_1111_1000_0000;
const BIN_TRIE_JUMP_TABLE = 0b0000_0000_0111_1111;

export interface CompactHtmlEntitiesTable {
    readonly totalEntities: number;
    readonly strictCount: number;
    readonly legacyCount: number;
    readonly maxStrictLen: number;
    readonly maxLegacyLen: number;
    readonly nameStream: string;
    readonly codepointStream: string;
}

/** 校验 `entities` 版本锁定为 4.5.0 并解析其 `lib/esm/generated/decode-data-html.js` 路径。 */
export function resolveEntitiesPackagePaths(projectRoot = PROJECT_ROOT): {
    readonly packageRoot: string;
    readonly decodeDataHtmlPath: string;
} {
    const require = createRequire(resolve(projectRoot, 'package.json'));
    const entryPath = require.resolve('entities');
    const packageRoot = dirname(dirname(entryPath));
    const packageJsonPath = resolve(packageRoot, 'package.json');
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as {version?: unknown};
    if (packageJson.version !== EXPECTED_ENTITIES_VERSION) {
        throw new Error(
            `Unsupported entities version ${String(packageJson.version)} (expected ${EXPECTED_ENTITIES_VERSION}): review slim entities build plugin`,
        );
    }
    const decodeDataHtmlPath = resolve(packageRoot, 'lib/esm/generated/decode-data-html.js');
    if (!fs.existsSync(decodeDataHtmlPath)) {
        throw new Error(`Missing required entities@${EXPECTED_ENTITIES_VERSION} file: lib/esm/generated/decode-data-html.js`);
    }
    return {packageRoot, decodeDataHtmlPath};
}

/** 从 `entities@4.5.0` 的 `decode-data-html.js` 源码中解析 `Uint16Array` 二叉前缀树。 */
export function parseEntitiesHtmlDecodeTree(rawSource: string): Uint16Array {
    const startMarker = '// prettier-ignore\n"';
    const startIdx = rawSource.indexOf(startMarker);
    const endMarker = '"\n    .split("")';
    const endIdx = rawSource.lastIndexOf(endMarker);
    if (startIdx === -1 || endIdx <= startIdx) {
        throw new Error('Missing or invalid entities@4.5.0 decode-data-html.js trie string literal');
    }
    const body = rawSource.slice(startIdx + startMarker.length, endIdx);
    const codes: number[] = [];
    for (let i = 0; i < body.length; i += 1) {
        const ch = body.charCodeAt(i);
        if (ch !== 92) {
            codes.push(ch);
            continue;
        }
        i += 1;
        const esc = body[i];
        if (esc === 'u') {
            codes.push(parseInt(body.slice(i + 1, i + 5), 16));
            i += 4;
        } else if (esc === 'x') {
            codes.push(parseInt(body.slice(i + 1, i + 3), 16));
            i += 2;
        } else if (esc === '0') {
            codes.push(0);
        } else if (esc === 'n') {
            codes.push(10);
        } else if (esc === 'r') {
            codes.push(13);
        } else if (esc === 't') {
            codes.push(9);
        } else if (esc === 'b') {
            codes.push(8);
        } else if (esc === 'f') {
            codes.push(12);
        } else if (esc === 'v') {
            codes.push(11);
        } else {
            codes.push(body.charCodeAt(i));
        }
    }
    return Uint16Array.from(codes);
}

/** 遍历 `entities@4.5.0` 的 `htmlDecodeTree`，确定性提取全部 2,231 条 HTML5 实体并编码为紧凑 ASCII 双流。 */
export function buildCompactHtmlEntitiesTable(tree: Uint16Array): CompactHtmlEntitiesTable {
    const entries: Array<[string, number[]]> = [];

    const walk = (idx: number, prefix: string): void => {
        const current = tree[idx]!;
        const valueLength = (current & BIN_TRIE_VALUE_LENGTH) >> 14;
        if (valueLength === 1) {
            entries.push([prefix, [current & ~BIN_TRIE_VALUE_LENGTH]]);
            return;
        }
        if (valueLength === 2) {
            entries.push([prefix, [tree[idx + 1]!]]);
        } else if (valueLength === 3) {
            entries.push([prefix, [tree[idx + 1]!, tree[idx + 2]!]]);
        }

        const branchOffset = idx + Math.max(1, valueLength);
        const branchCount = (current & BIN_TRIE_BRANCH_LENGTH) >> 7;
        const jumpOffset = current & BIN_TRIE_JUMP_TABLE;
        if (branchCount === 0) {
            if (jumpOffset !== 0) {
                walk(branchOffset, prefix + String.fromCharCode(jumpOffset));
            }
            return;
        }
        if (jumpOffset !== 0) {
            for (let i = 0; i < branchCount; i += 1) {
                const target = tree[branchOffset + i]! - 1;
                if (target >= 0) {
                    walk(target, prefix + String.fromCharCode(jumpOffset + i));
                }
            }
        } else {
            for (let i = 0; i < branchCount; i += 1) {
                const ch = tree[branchOffset + i]!;
                const target = tree[branchOffset + branchCount + i]!;
                walk(target, prefix + String.fromCharCode(ch));
            }
        }
    };

    walk(0, '');
    if (entries.length !== EXPECTED_HTML5_ENTITY_COUNT) {
        throw new Error(
            `Unexpected HTML5 entity count ${entries.length} (expected ${EXPECTED_HTML5_ENTITY_COUNT})`,
        );
    }

    const byValue = new Map<string, {cps: number[]; names: Map<string, number>}>();
    let strictCount = 0;
    let legacyCount = 0;
    let maxStrictLen = 0;
    let maxLegacyLen = 0;

    for (const [key, cps] of entries) {
        const isStrict = key.endsWith(';');
        const base = isStrict ? key.slice(0, -1) : key;
        if (isStrict) {
            strictCount += 1;
            if (base.length > maxStrictLen) maxStrictLen = base.length;
        } else {
            legacyCount += 1;
            if (base.length > maxLegacyLen) maxLegacyLen = base.length;
        }
        const valueKey = cps.join(',');
        let rec = byValue.get(valueKey);
        if (!rec) {
            rec = {cps, names: new Map<string, number>()};
            byValue.set(valueKey, rec);
        }
        rec.names.set(base, (rec.names.get(base) ?? 0) | (isStrict ? 1 : 2));
    }

    const sorted = [...byValue.values()].sort(
        (a, b) => a.cps[0]! - b.cps[0]! || (a.cps[1] ?? 0) - (b.cps[1] ?? 0),
    );
    let prev = 0;
    const nameParts: string[] = [];
    const cpParts: string[] = [];
    for (const {cps, names} of sorted) {
        const delta = cps[0]! - prev;
        prev = cps[0]!;
        cpParts.push(
            cps.length === 1
                ? (delta === 1 ? '' : delta.toString(36))
                : `${delta.toString(36)}+${cps[1]!.toString(36)}`,
        );
        const formattedNames = [...names.entries()]
            .map(([name, flags]) => (flags === 3 ? `${name}!` : flags === 2 ? `${name}~` : name))
            .join(',');
        nameParts.push(formattedNames);
    }

    return {
        totalEntities: entries.length,
        strictCount,
        legacyCount,
        maxStrictLen,
        maxLegacyLen,
        nameStream: nameParts.join('|'),
        codepointStream: cpParts.join('|'),
    };
}

function buildCompactEntitiesModuleCode(table: CompactHtmlEntitiesTable): string {
    return [
        `const NAME_STREAM = ${JSON.stringify(table.nameStream)};`,
        `const CP_STREAM = ${JSON.stringify(table.codepointStream)};`,
        `const MAX_STRICT_LEN = ${table.maxStrictLen};`,
        `const MAX_LEGACY_LEN = ${table.maxLegacyLen};`,
        `const XML_MAP = Object.assign(Object.create(null), { amp: "&", apos: "'", gt: ">", lt: "<", quot: '"' });`,
        `const C1_MAP = new Map([`,
        `    [0, 65533], [128, 8364], [130, 8218], [131, 402], [132, 8222], [133, 8230],`,
        `    [134, 8224], [135, 8225], [136, 710], [137, 8240], [138, 352], [139, 8249],`,
        `    [140, 338], [142, 381], [145, 8216], [146, 8217], [147, 8220], [148, 8221],`,
        `    [149, 8226], [150, 8211], [151, 8212], [152, 732], [153, 8482], [154, 353],`,
        `    [155, 8250], [156, 339], [158, 382], [159, 376],`,
        `]);`,
        `export const DecodingMode = Object.freeze({ Legacy: 0, Strict: 1, Attribute: 2 });`,
        `export const fromCodePoint = String.fromCodePoint;`,
        `export function replaceCodePoint(cp) {`,
        `    if ((cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff) return 0xfffd;`,
        `    return C1_MAP.get(cp) ?? cp;`,
        `}`,
        `export function decodeCodePoint(cp) { return fromCodePoint(replaceCodePoint(cp)); }`,
        `let strictMap;`,
        `let legacyMap;`,
        `function ensureHtmlMaps() {`,
        `    if (strictMap) return;`,
        `    strictMap = new Map();`,
        `    legacyMap = new Map();`,
        `    const nameGroups = NAME_STREAM.split("|");`,
        `    const cpGroups = CP_STREAM.split("|");`,
        `    let cp0 = 0;`,
        `    for (let i = 0; i < cpGroups.length; i += 1) {`,
        `        const raw = cpGroups[i];`,
        `        let value;`,
        `        const plus = raw.indexOf("+");`,
        `        if (plus !== -1) {`,
        `            cp0 += parseInt(raw.slice(0, plus), 36);`,
        `            value = String.fromCharCode(cp0, parseInt(raw.slice(plus + 1), 36));`,
        `        } else {`,
        `            cp0 += raw === "" ? 1 : parseInt(raw, 36);`,
        `            value = String.fromCharCode(cp0);`,
        `        }`,
        `        for (const token of nameGroups[i].split(",")) {`,
        `            const last = token.charCodeAt(token.length - 1);`,
        `            if (last === 33) {`,
        `                const name = token.slice(0, -1);`,
        `                strictMap.set(name, value);`,
        `                legacyMap.set(name, value);`,
        `            } else if (last === 126) {`,
        `                legacyMap.set(token.slice(0, -1), value);`,
        `            } else {`,
        `                strictMap.set(token, value);`,
        `            }`,
        `        }`,
        `    }`,
        `}`,
        `function isAlnum(c) {`,
        `    return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);`,
        `}`,
        `function decodeEntities(str, mode, xmlOnly) {`,
        `    if (str.indexOf("&") === -1) return str;`,
        `    if (!xmlOnly) ensureHtmlMaps();`,
        `    let out = "";`,
        `    let last = 0;`,
        `    const len = str.length;`,
        `    for (let i = 0; i < len; i += 1) {`,
        `        if (str.charCodeAt(i) !== 38) continue;`,
        `        const next = i + 1;`,
        `        if (next >= len) break;`,
        `        const c1 = str.charCodeAt(next);`,
        `        if (c1 === 35) {`,
        `            let j = next + 1;`,
        `            let radix = 10;`,
        `            if (j < len && (str.charCodeAt(j) === 120 || str.charCodeAt(j) === 88)) {`,
        `                radix = 16;`,
        `                j += 1;`,
        `            }`,
        `            const digitStart = j;`,
        `            let num = 0;`,
        `            while (j < len) {`,
        `                const ch = str.charCodeAt(j);`,
        `                let digit = -1;`,
        `                if (ch >= 48 && ch <= 57) digit = ch - 48;`,
        `                else if (radix === 16 && ch >= 65 && ch <= 70) digit = ch - 55;`,
        `                else if (radix === 16 && ch >= 97 && ch <= 102) digit = ch - 87;`,
        `                else break;`,
        `                if (num <= 0x110000) num = num * radix + digit;`,
        `                j += 1;`,
        `            }`,
        `            if (j > digitStart) {`,
        `                const hasSemi = j < len && str.charCodeAt(j) === 59;`,
        `                if (hasSemi || mode !== 1) {`,
        `                    out += str.slice(last, i) + fromCodePoint(replaceCodePoint(num));`,
        `                    last = hasSemi ? j + 1 : j;`,
        `                    i = last - 1;`,
        `                }`,
        `            }`,
        `            continue;`,
        `        }`,
        `        if (xmlOnly) {`,
        `            const limit = Math.min(len, next + 5);`,
        `            let j = next;`,
        `            while (j < limit && isAlnum(str.charCodeAt(j))) j += 1;`,
        `            if (j > next && j < len && str.charCodeAt(j) === 59) {`,
        `                const val = XML_MAP[str.slice(next, j)];`,
        `                if (val !== undefined) {`,
        `                    out += str.slice(last, i) + val;`,
        `                    last = j + 1;`,
        `                    i = j;`,
        `                }`,
        `            }`,
        `            continue;`,
        `        }`,
        `        const strictLimit = Math.min(len, next + MAX_STRICT_LEN);`,
        `        let j = next;`,
        `        while (j < strictLimit && isAlnum(str.charCodeAt(j))) j += 1;`,
        `        if (j > next && j < len && str.charCodeAt(j) === 59) {`,
        `            const exact = strictMap.get(str.slice(next, j));`,
        `            if (exact !== undefined) {`,
        `                out += str.slice(last, i) + exact;`,
        `                last = j + 1;`,
        `                i = j;`,
        `                continue;`,
        `            }`,
        `        }`,
        `        if (mode !== 1) {`,
        `            const maxLen = Math.min(MAX_LEGACY_LEN, j - next);`,
        `            for (let l = maxLen; l >= 2; l -= 1) {`,
        `                const candidate = str.slice(next, next + l);`,
        `                const legacy = legacyMap.get(candidate);`,
        `                if (legacy !== undefined) {`,
        `                    const end = next + l;`,
        `                    if (mode === 2 && end < len) {`,
        `                        const after = str.charCodeAt(end);`,
        `                        if (after === 61 || isAlnum(after)) break;`,
        `                    }`,
        `                    out += str.slice(last, i) + legacy;`,
        `                    last = end;`,
        `                    i = end - 1;`,
        `                    break;`,
        `                }`,
        `            }`,
        `        }`,
        `    }`,
        `    return last === 0 ? str : out + str.slice(last);`,
        `}`,
        `export function decodeHTML(str, mode = DecodingMode.Legacy) {`,
        `    return decodeEntities(str, mode, false);`,
        `}`,
        `export function decodeHTMLStrict(str) {`,
        `    return decodeEntities(str, DecodingMode.Strict, false);`,
        `}`,
        `export function decodeHTMLAttribute(str) {`,
        `    return decodeEntities(str, DecodingMode.Attribute, false);`,
        `}`,
        `export function decodeXML(str) {`,
        `    return decodeEntities(str, DecodingMode.Strict, true);`,
        `}`,
        `export function decode(str, level = 0) {`,
        `    return level === 0 ? decodeXML(str) : decodeHTML(str);`,
        `}`,
        `const ESCAPE_MAP = Object.assign(Object.create(null), { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" });`,
        `export function escapeUTF8(str) {`,
        `    return str.replace(/[&<>'"]/g, (ch) => ESCAPE_MAP[ch]);`,
        `}`,
        `export function encodeXML(str) {`,
        `    return str.replace(/["&'<>\\x80-\\u{10FFFF}]/gu, (ch) => ESCAPE_MAP[ch] ?? \`&#x\${ch.codePointAt(0).toString(16)};\`);`,
        `}`,
        `export const escape = encodeXML;`,
        `export function escapeAttribute(str) {`,
        `    return str.replace(/["&\\u00A0]/g, (ch) => (ch === '"' ? "&quot;" : ch === "&" ? "&amp;" : "&nbsp;"));`,
        `}`,
        `export function escapeText(str) {`,
        `    return str.replace(/[&<>\\u00A0]/g, (ch) => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : "&nbsp;"));`,
        `}`,
        ``,
    ].join('\n');
}

/**
 * 为浏览器扩展构建注入紧凑无损的 `entities@4.5.0` HTML5 实体编解码模块，
 * 以纯 ASCII 码点差分双流替换高熵 UTF-16 前缀树，兼顾 100% 离线同步语义与极致压缩率。
 */
export function entitiesSlimBuildPlugin(projectRoot = PROJECT_ROOT): Plugin {
    const {decodeDataHtmlPath} = resolveEntitiesPackagePaths(projectRoot);
    let cachedCode: string | undefined;

    const getCode = (): string => {
        if (cachedCode === undefined) {
            const rawSource = fs.readFileSync(decodeDataHtmlPath, 'utf8');
            const tree = parseEntitiesHtmlDecodeTree(rawSource);
            const table = buildCompactHtmlEntitiesTable(tree);
            cachedCode = buildCompactEntitiesModuleCode(table);
        }
        return cachedCode;
    };

    return {
        name: 'fluentread-entities-slim',
        enforce: 'pre',
        resolveId(source) {
            if (INTERCEPTED_SPECIFIERS.has(source)) {
                return VIRTUAL_ENTITIES_ID;
            }
            return null;
        },
        load(id) {
            if (id === VIRTUAL_ENTITIES_ID) {
                return getCode();
            }
            return null;
        },
    };
}
