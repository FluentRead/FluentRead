// 从固定 Unicode 17.0.0 Unihan_Variants.txt 提取单向专属字形；运行时不下载数据。
// 用法：node scripts/testing/generate-chinese-variants.mjs /path/to/Unihan_Variants.txt /path/to/Unihan_IRGSources.txt
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

const input = readFileSync(process.argv[2], 'utf8');
if (!input.includes('# Unicode Version 17.0.0')) throw new Error('需要 Unicode 17.0.0 数据');
const sourceInput = readFileSync(process.argv[3], 'utf8');
if (!sourceInput.includes('# Unicode Version 17.0.0')) throw new Error('需要 Unicode 17.0.0 IRG 来源数据');
const sources = new Map();
for (const line of sourceInput.split('\n')) {
    const [code, property] = line.split('\t');
    if (!['kIRG_GSource', 'kIRG_JSource'].includes(property)) continue;
    const properties = sources.get(code) ?? new Set();
    properties.add(property);
    sources.set(code, properties);
}
const variants = new Map();
for (const line of input.split('\n')) {
    const [code, property] = line.split('\t');
    if (!['kSimplifiedVariant', 'kTraditionalVariant'].includes(property)) continue;
    const properties = variants.get(code) ?? new Set();
    properties.add(property);
    variants.set(code, properties);
}
// 同时有两种属性的字可能在两种书写体系中均合法，不作为专属字形。
const codePoints = property => [...variants]
    .filter(([, properties]) => properties.size === 1 && properties.has(property))
    .map(([code]) => Number.parseInt(code.slice(2), 16))
    .sort((a, b) => a - b);
const simplifiedPoints = codePoints('kTraditionalVariant');
const traditionalPoints = codePoints('kSimplifiedVariant');
// 用中国来源、没有日本来源的常用单向简体字补充语境证据；来源不等于语言，
// 因此只补充既有中文规则，不为所有 Han 或共享日文新字体推断普通话。
const simplifiedEvidenceSet = new Set([...variants].filter(([code, properties]) => {
    const codePoint = Number.parseInt(code.slice(2), 16);
    return codePoint >= 0x4E00 && codePoint <= 0x9FFF
        && properties.size === 1 && properties.has('kTraditionalVariant')
        && sources.get(code)?.has('kIRG_GSource') && !sources.get(code)?.has('kIRG_JSource');
}).map(([code]) => Number.parseInt(code.slice(2), 16)));
const encodeRanges = points => {
    const bytes = [];
    const pushVarint = value => {
        let n = value;
        while (n >= 0x80) { bytes.push((n & 0x7f) | 0x80); n >>>= 7; }
        bytes.push(n);
    };
    let index = 0;
    let prev = 0;
    while (index < points.length) {
        const start = points[index];
        let len = 1;
        while (index + len < points.length && points[index + len] === start + len) len += 1;
        const delta = start - prev;
        if (len === 1) {
            pushVarint(delta * 2);
        } else {
            pushVarint(delta * 2 + 1);
            pushVarint(len - 2);
        }
        prev = start + len;
        index += len;
    }
    return Buffer.from(bytes).toString('base64').replace(/=+$/, '');
};
const evidenceIndices = simplifiedPoints
    .map((point, index) => (simplifiedEvidenceSet.has(point) ? index : -1))
    .filter(index => index >= 0);
const evidenceBitset = Buffer.alloc(Math.ceil((Math.max(...evidenceIndices) + 1) / 8));
for (const index of evidenceIndices) evidenceBitset[index >> 3] |= (1 << (index & 7));
const output = `/**
 * @file src/core/language/chineseVariants.ts
 * 文件职责：保存 Unicode 17.0.0 简繁专属汉字数据，补齐人工短表之外的冲突检测。
 * 主要内容：由 scripts/testing/generate-chinese-variants.mjs 从 Unihan_Variants.txt 和 Unihan_IRGSources.txt 生成；以无损码点差值区间变长整数与简体子集位图的无填充 Base64 字符串保存全部单向变体及中国来源简体证据字，供 chineseText.ts 首次使用时惰性解码。
 * 模块边界：仅导出静态字符数据，不转换原文、不检测语言、不请求网络；使用时必须另行确认中文语境。
 * 来源：https://www.unicode.org/Public/17.0.0/ucd/Unihan.zip
 * 原文件 SHA-256：${createHash('sha256').update(input).digest('hex')}
 * IRG 来源文件 SHA-256：${createHash('sha256').update(sourceInput).digest('hex')}
 * Copyright © 2025 Unicode, Inc. Unicode License V3，见 public/third-party-notices/unicode-17.0.0.txt。
 * 自动生成，请勿手工编辑。
 */

export const simplifiedOnlyCharactersEncoded = '${encodeRanges(simplifiedPoints)}';
export const traditionalOnlyCharactersEncoded = '${encodeRanges(traditionalPoints)}';
export const simplifiedChineseEvidenceBitsetEncoded = '${evidenceBitset.toString('base64').replace(/=+$/, '')}';
`;
writeFileSync(new URL('../../src/core/language/chineseVariants.ts', import.meta.url), output);
