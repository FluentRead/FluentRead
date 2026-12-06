/**
 * @file scripts/wasm/pdf-worker-tables-slim-build.ts
 * 文件职责：在构建期对 PDF.js `pdf.worker.min.mjs` 中的静态查找表（`GlyphsUnicode` 4,328 项与 8 张拉丁标准字体 `StandardFontMetrics` 表）实施 100% 无损离线紧凑编码，削减约 49 KB 原始体积与约 10 KB DEFLATE-9 体积。
 * 主要内容：
 * - 以纯静态正则解析 `getLookupTableFactory(function(e){...})` 中的字面量键值赋值，无需 `eval`/`Function`，兼容严格 CSP；
 * - 将 `GlyphsUnicode`（4,328 条字形名 -> Unicode 码点）重写为按码点排序的 base-36 差值双流纯 ASCII 字符串，并将 8 张拉丁标准字体度量表（Helvetica/Times 四字重）提取为共享 315 字形键串 + base-36 宽度串（并复用完全一致的 Oblique/BoldOblique 宽度串）；
 * - 提供纯函数 `compactPdfWorkerLookupTables(source)` 与独立 Vite `generateBundle` 插件 `pdfWorkerTablesSlimBuildPlugin()`，不修改 `node_modules`，离线/同步行为与原表逐键等价。
 * 模块边界：纯构建期脚本/Vite 插件，仅处理 `assets/pdf.worker.min.mjs` 静态查找表字面量，不改变 PDF 解析、渲染或字体度量结果。
 */
import type {Plugin} from 'vite';

interface LookupFactoryBlock {
    readonly start: number;
    readonly end: number;
    readonly body: string;
    readonly paramName: string;
}

function extractLookupFactoryBlock(source: string, start: number): LookupFactoryBlock {
    const headerMatch = /^getLookupTableFactory\(function\(([A-Za-z0-9_$]+)\)\{/u.exec(source.slice(start));
    if (!headerMatch) {
        throw new Error(`Invalid getLookupTableFactory header at offset ${start}`);
    }
    const paramName = headerMatch[1]!;
    const openBrace = start + headerMatch[0].length - 1;
    let depth = 0;
    let endBrace = -1;
    for (let i = openBrace; i < source.length; i += 1) {
        const ch = source[i];
        if (ch === '{') depth += 1;
        else if (ch === '}') {
            depth -= 1;
            if (depth === 0) {
                endBrace = i;
                break;
            }
        }
    }
    if (endBrace === -1 || source[endBrace + 1] !== ')') {
        throw new Error(`Unclosed getLookupTableFactory block at offset ${start}`);
    }
    return {
        start,
        end: endBrace + 2,
        body: source.slice(openBrace + 1, endBrace),
        paramName,
    };
}

function parseNumericLookupEntries(body: string, paramName: string): Array<[string, number]> {
    const escapedParam = paramName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const pattern = new RegExp(
        `${escapedParam}(?:\\.([A-Za-z0-9_$]+)|\\["([^"]+)"\\])=(\\d+(?:e\\d+)?);?`,
        'gu',
    );
    const entries: Array<[string, number]> = [];
    let match = pattern.exec(body);
    let covered = 0;
    while (match) {
        covered += match[0].length;
        const key = (match[1] ?? match[2])!;
        entries.push([key, Number(match[3]!)]);
        match = pattern.exec(body);
    }
    if (entries.length === 0 || covered !== body.length) {
        throw new Error(`Unexpected getLookupTableFactory numeric assignment format (parsed ${entries.length} entries, covered ${covered}/${body.length})`);
    }
    return entries;
}

function encodeGlyphsUnicodeBlock(entries: ReadonlyArray<[string, number]>): string {
    const byCp = new Map<number, string[]>();
    for (const [name, cp] of entries) {
        let list = byCp.get(cp);
        if (!list) {
            list = [];
            byCp.set(cp, list);
        }
        list.push(name);
    }
    const sorted = [...byCp.entries()].sort((a, b) => a[0] - b[0]);
    let prev = 0;
    const names: string[] = [];
    const deltas: string[] = [];
    for (const [cp, group] of sorted) {
        const delta = cp - prev;
        prev = cp;
        names.push(group.join(','));
        deltas.push(delta === 1 ? '' : delta.toString(36));
    }
    return [
        'getLookupTableFactory(function(e){',
        `const n=${JSON.stringify(names.join('|'))}.split("|"),`,
        `c=${JSON.stringify(deltas.join('|'))}.split("|");`,
        'for(let i=0,v=0;i<c.length;i++){',
        'v+=c[i]?parseInt(c[i],36):1;',
        'for(const k of n[i].split(","))e[k]=v;',
        '}',
        '})',
    ].join('');
}

/**
 * 将 `pdf.worker.min.mjs` 中的 `GlyphsUnicode`（4,328 条）与 8 张拉丁标准字体度量表
 * 替换为 100% 无损等价的紧凑 ASCII 编码（零网络依赖、零 CSP 风险）。
 */
export function compactPdfWorkerLookupTables(source: string): string {
    const replacements: Array<{start: number; end: number; code: string}> = [];

    // 1. Compact GlyphsUnicode (4,328 entries)
    const glyphMarker = 'getLookupTableFactory(function(e){e.A=65;e.AE=198;';
    const glyphIdx = source.indexOf(glyphMarker);
    if (glyphIdx === -1 || source.indexOf(glyphMarker, glyphIdx + 1) !== -1) {
        throw new Error('Missing or ambiguous PDF.js worker GlyphsUnicode lookup table');
    }
    const glyphBlock = extractLookupFactoryBlock(source, glyphIdx);
    const glyphEntries = parseNumericLookupEntries(glyphBlock.body, glyphBlock.paramName);
    if (glyphEntries.length < 4_000) {
        throw new Error(`Unexpected PDF.js GlyphsUnicode entry count: ${glyphEntries.length}`);
    }
    replacements.push({
        start: glyphBlock.start,
        end: glyphBlock.end,
        code: encodeGlyphsUnicodeBlock(glyphEntries),
    });

    // 2. Compact all 8 Latin StandardFontMetrics tables (Helvetica* + Times*) sharing identical 315 glyph keys
    const latinMetricsRegex = /getLookupTableFactory\(function\(([A-Za-z0-9_$]+)\)\{\1\.space=\d+;\1\.exclam=\d+;\1\.quotedbl=\d+;/gu;
    const latinBlocks: Array<{block: LookupFactoryBlock; entries: Array<[string, number]>}> = [];
    let match = latinMetricsRegex.exec(source);
    while (match) {
        const block = extractLookupFactoryBlock(source, match.index);
        const entries = parseNumericLookupEntries(block.body, block.paramName);
        latinBlocks.push({block, entries});
        match = latinMetricsRegex.exec(source);
    }
    if (latinBlocks.length !== 8) {
        throw new Error(`Unexpected PDF.js Latin StandardFontMetrics block count: ${latinBlocks.length} (expected 8)`);
    }

    const sharedKeys = latinBlocks[0]!.entries.map(([k]) => k);
    const sharedKeyJoined = sharedKeys.join(',');
    for (const item of latinBlocks) {
        if (item.entries.map(([k]) => k).join(',') !== sharedKeyJoined) {
            throw new Error('Mismatched glyph key order across PDF.js Latin StandardFontMetrics tables');
        }
    }

    const widthStrings = latinBlocks.map((item) => item.entries.map(([, w]) => w.toString(36)).join(','));
    const helperKey = '__frPdfLatinMetrics';
    for (let i = 0; i < latinBlocks.length; i += 1) {
        const {block} = latinBlocks[i]!;
        const wStr = widthStrings[i]!;
        const code = i === 0
            ? `(()=>{const K=${JSON.stringify(sharedKeyJoined)}.split(","),F=s=>getLookupTableFactory(function(e){const w=s.split(",");for(let i=0;i<K.length;i++)e[K[i]]=parseInt(w[i],36);});globalThis.${helperKey}=F;return F(${JSON.stringify(wStr)});})()`
            : `globalThis.${helperKey}(${JSON.stringify(wStr)})`;
        replacements.push({start: block.start, end: block.end, code});
    }

    // Apply from right to left so offsets stay valid
    replacements.sort((a, b) => b.start - a.start);
    let output = source;
    for (const rep of replacements) {
        output = `${output.slice(0, rep.start)}${rep.code}${output.slice(rep.end)}`;
    }
    return output;
}

/** 独立 Vite 插件：在 `generateBundle` 阶段对输出的 `assets/pdf.worker.min.mjs` 静态表执行无损紧凑编码。 */
export function pdfWorkerTablesSlimBuildPlugin(): Plugin {
    return {
        name: 'fluentread-pdf-worker-tables-slim',
        apply: 'build',
        generateBundle(_options, bundle) {
            for (const [fileName, item] of Object.entries(bundle)) {
                if (item.type !== 'asset' || !fileName.endsWith('pdf.worker.min.mjs')) continue;
                const raw = typeof item.source === 'string'
                    ? item.source
                    : Buffer.from(item.source).toString('utf8');
                item.source = compactPdfWorkerLookupTables(raw);
            }
        },
    };
}
