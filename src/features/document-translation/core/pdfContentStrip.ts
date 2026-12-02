/**
 * @file src/features/document-translation/core/pdfContentStrip.ts
 * 文件职责：在纯字节层面解析 PDF 页面内容流，按目标区域精确剔除待替换或裁切区外的文本绘制算子，并从图形状态提取原文前景色。
 * 主要内容：实现符合 PDF 内容流语法的词法扫描、图形状态栈（q/Q/cm/颜色/文字状态）与文字矩阵推演；支持 Tj、TJ、'、" 算子的字节级原地替换与 TJ 逐项留白，按需递归处理与目标区域相交的 Form XObject，遇到内联图像或无法安全改写的内容流时显式返回失败供上层回退。
 * 模块边界：无浏览器、DOM、Canvas 或 pdf-lib 对象依赖的纯算法模块；字体字宽表和 Form XObject 解析由服务层注入。
 */

export type PdfMat6 = readonly [number, number, number, number, number, number];
export type PdfRgbColor = readonly [number, number, number];

export interface PdfStripRect {
    x: number;
    y: number;
    width: number;
    height: number;
    blockIndex?: number;
}

export interface PdfContentFontMetrics {
    twoByte: boolean;
    defaultWidth: number;
    widths?: ReadonlyMap<number, number>;
}

export interface PdfContentFormInfo {
    bytes: Uint8Array;
    matrix: PdfMat6;
    bbox?: readonly [number, number, number, number];
    fontMetrics: ReadonlyMap<string, PdfContentFontMetrics>;
    resolveForm?: (name: string) => PdfContentFormInfo | null;
}

export interface PdfStrippedFormPatch {
    bytes: Uint8Array;
    nestedForms: ReadonlyMap<string, PdfStrippedFormPatch>;
}

export interface StripPdfContentOptions {
    mode: 'erase-inside' | 'keep-inside';
    targetRects: readonly PdfStripRect[];
    preservedRects?: readonly PdfStripRect[];
    toPageMatrix: PdfMat6;
    fontMetrics: ReadonlyMap<string, PdfContentFontMetrics>;
    resolveForm?: (name: string) => PdfContentFormInfo | null;
    maxDepth?: number;
}

export interface StripPdfContentResult {
    ok: boolean;
    bytes: Uint8Array;
    strippedCount: number;
    strippedBlockIndexes: ReadonlySet<number>;
    blockColors: ReadonlyMap<number, PdfRgbColor>;
    modifiedForms: ReadonlyMap<string, PdfStrippedFormPatch>;
}

type StringToken = {kind: 'string' | 'hex'; start: number; end: number; text: string};

type Token =
    | StringToken
    | {kind: 'name' | 'op'; start: number; end: number; text: string}
    | {kind: 'number'; start: number; end: number; value: number}
    | {kind: 'array'; start: number; end: number; items: Token[]}
    | {kind: 'dict'; start: number; end: number};

interface Statement {
    op: string;
    operands: Token[];
    start: number;
    end: number;
}

interface GraphicsState {
    ctm: PdfMat6;
    fillColor: PdfRgbColor;
    fontName: string;
    fontSize: number;
    leading: number;
    hScale: number;
    charSpace: number;
    wordSpace: number;
    rise: number;
}

const IDENTITY: PdfMat6 = [1, 0, 0, 1, 0, 0];
const DEFAULT_FONT: PdfContentFontMetrics = {twoByte: false, defaultWidth: 500};
const REPOSITION_OPS = new Set(['Tm', 'Td', 'TD', 'T*', 'ET']);
const TEXT_SHOW_OPS = new Set(['Tj', 'TJ', "'", '"']);

export function multiplyPdfMatrix(a: PdfMat6, b: PdfMat6): PdfMat6 {
    return [
        a[0] * b[0] + a[2] * b[1],
        a[1] * b[0] + a[3] * b[1],
        a[0] * b[2] + a[2] * b[3],
        a[1] * b[2] + a[3] * b[3],
        a[0] * b[4] + a[2] * b[5] + a[4],
        a[1] * b[4] + a[3] * b[5] + a[5],
    ];
}

function isWhitespace(byte: number): boolean {
    return byte === 0x00 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d || byte === 0x20;
}

function isDelimiter(byte: number): boolean {
    return byte === 0x28 || byte === 0x29 || byte === 0x3c || byte === 0x3e || byte === 0x5b || byte === 0x5d
        || byte === 0x7b || byte === 0x7d || byte === 0x2f || byte === 0x25;
}

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
    let out = '';
    for (let index = start; index < end; index += 1) out += String.fromCharCode(bytes[index]);
    return out;
}

function clamp01(value: number): number {
    return Math.max(0, Math.min(1, value));
}

function cmykToRgb(c: number, m: number, y: number, k: number): PdfRgbColor {
    const cc = clamp01(c), mm = clamp01(m), yy = clamp01(y), kk = clamp01(k);
    return [(1 - cc) * (1 - kk), (1 - mm) * (1 - kk), (1 - yy) * (1 - kk)];
}

function tokenizeContentStream(bytes: Uint8Array): Statement[] | null {
    const length = bytes.length;
    let position = 0;

    const skipIgnored = () => {
        while (position < length) {
            const byte = bytes[position];
            if (isWhitespace(byte)) {position += 1; continue;}
            if (byte === 0x25) {
                while (position < length && bytes[position] !== 0x0a && bytes[position] !== 0x0d) position += 1;
                continue;
            }
            break;
        }
    };

    const readToken = (): Token | null => {
        const start = position;
        const byte = bytes[position];
        if (byte === 0x28) {
            position += 1;
            let depth = 1;
            while (position < length && depth > 0) {
                const current = bytes[position];
                if (current === 0x5c) {position += 2; continue;}
                if (current === 0x28) depth += 1;
                else if (current === 0x29) depth -= 1;
                position += 1;
            }
            if (depth !== 0) return null;
            return {kind: 'string', start, end: position, text: asciiSlice(bytes, start + 1, position - 1)};
        }
        if (byte === 0x3c) {
            if (bytes[position + 1] === 0x3c) {
                position += 2;
                let depth = 1;
                while (depth > 0) {
                    skipIgnored();
                    if (position >= length) return null;
                    if (bytes[position] === 0x3c && bytes[position + 1] === 0x3c) {depth += 1; position += 2;}
                    else if (bytes[position] === 0x3e && bytes[position + 1] === 0x3e) {depth -= 1; position += 2;}
                    else if (!readToken()) return null;
                }
                return {kind: 'dict', start, end: position};
            }
            position += 1;
            while (position < length && bytes[position] !== 0x3e) position += 1;
            if (position >= length) return null;
            position += 1;
            return {kind: 'hex', start, end: position, text: asciiSlice(bytes, start + 1, position - 1)};
        }
        if (byte === 0x5b) {
            position += 1;
            const items: Token[] = [];
            while (true) {
                skipIgnored();
                if (position >= length) return null;
                if (bytes[position] === 0x5d) {position += 1; return {kind: 'array', start, end: position, items};}
                const item = readToken();
                if (!item) return null;
                items.push(item);
            }
        }
        if (byte === 0x2f) {
            position += 1;
            while (position < length && !isWhitespace(bytes[position]) && !isDelimiter(bytes[position])) position += 1;
            return {kind: 'name', start, end: position, text: asciiSlice(bytes, start + 1, position)};
        }
        if (isDelimiter(byte)) return null;
        while (position < length && !isWhitespace(bytes[position]) && !isDelimiter(bytes[position])) position += 1;
        const text = asciiSlice(bytes, start, position);
        if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/u.test(text)) {
            return {kind: 'number', start, end: position, value: Number(text)};
        }
        return {kind: 'op', start, end: position, text};
    };

    const statements: Statement[] = [];
    let operands: Token[] = [];
    while (true) {
        skipIgnored();
        if (position >= length) break;
        const token = readToken();
        if (!token) return null;
        if (token.kind === 'op' && token.text !== 'true' && token.text !== 'false' && token.text !== 'null') {
            // 内联图像二进制段可能含任意 EI 字节序列，遇到时放弃原地改写，交由上层安全回退。
            if (token.text === 'BI') return null;
            statements.push({
                op: token.text,
                operands,
                start: operands.length ? operands[0].start : token.start,
                end: token.end,
            });
            operands = [];
        } else {
            operands.push(token);
        }
    }
    return statements;
}

function decodePdfLiteralString(text: string): Uint8Array {
    const out: number[] = [];
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code !== 0x5c) {out.push(code & 0xff); continue;}
        index += 1;
        const next = text.charCodeAt(index);
        if (next === 0x0d) {if (text.charCodeAt(index + 1) === 0x0a) index += 1; continue;}
        if (next === 0x0a) continue;
        if (next === 0x6e) out.push(0x0a);
        else if (next === 0x72) out.push(0x0d);
        else if (next === 0x74) out.push(0x09);
        else if (next === 0x62) out.push(0x08);
        else if (next === 0x66) out.push(0x0c);
        else if (next >= 0x30 && next <= 0x37) {
            let octal = next - 0x30;
            for (let step = 0; step < 2 && index + 1 < text.length; step += 1) {
                const digit = text.charCodeAt(index + 1);
                if (digit < 0x30 || digit > 0x37) break;
                octal = octal * 8 + (digit - 0x30);
                index += 1;
            }
            out.push(octal & 0xff);
        } else {
            out.push(next & 0xff);
        }
    }
    return Uint8Array.from(out);
}

function decodePdfHexString(text: string): Uint8Array {
    const clean = text.replace(/\s+/gu, '');
    const out = new Uint8Array(Math.ceil(clean.length / 2));
    for (let index = 0; index < out.length; index += 1) {
        const high = parseInt(clean[index * 2], 16) || 0;
        const low = parseInt(clean[index * 2 + 1] ?? '0', 16) || 0;
        out[index] = (high << 4) | low;
    }
    return out;
}

function decodeStringToken(token: StringToken): Uint8Array {
    return token.kind === 'string' ? decodePdfLiteralString(token.text) : decodePdfHexString(token.text);
}

function measureStringAdvance(
    raw: Uint8Array,
    metrics: PdfContentFontMetrics,
    state: GraphicsState,
): {dx: number; tjOffset: number} {
    const fontSize = state.fontSize;
    const hScale = state.hScale;
    let totalWidthThousand = 0;
    let totalSpaceAdvance = 0;
    if (metrics.twoByte) {
        for (let index = 0; index + 1 < raw.length; index += 2) {
            const code = (raw[index] << 8) | raw[index + 1];
            totalWidthThousand += metrics.widths?.get(code) ?? metrics.defaultWidth;
            totalSpaceAdvance += state.charSpace;
        }
    } else {
        for (let index = 0; index < raw.length; index += 1) {
            const code = raw[index];
            totalWidthThousand += metrics.widths?.get(code) ?? metrics.defaultWidth;
            totalSpaceAdvance += state.charSpace + (code === 0x20 ? state.wordSpace : 0);
        }
    }
    const dx = ((totalWidthThousand / 1000) * fontSize + totalSpaceAdvance) * hScale;
    const tjOffset = fontSize !== 0 ? -(totalWidthThousand + (totalSpaceAdvance * 1000) / fontSize) : 0;
    return {dx, tjOffset};
}

function formatNumber(value: number): string {
    return Number(value.toFixed(2)).toString();
}

function pointInRect(x: number, y: number, rect: PdfStripRect, pad: number): boolean {
    return x >= rect.x - pad && x <= rect.x + rect.width + pad
        && y >= rect.y - pad && y <= rect.y + rect.height + pad;
}

function rectIntersects(a: {minX: number; minY: number; maxX: number; maxY: number}, b: PdfStripRect, pad: number): boolean {
    return a.minX <= b.x + b.width + pad && a.maxX >= b.x - pad
        && a.minY <= b.y + b.height + pad && a.maxY >= b.y - pad;
}

function transformBBox(matrix: PdfMat6, bbox: readonly [number, number, number, number]): {minX: number; minY: number; maxX: number; maxY: number} {
    const [x0, y0, x1, y1] = bbox;
    const corners: Array<[number, number]> = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [cx, cy] of corners) {
        const px = matrix[0] * cx + matrix[2] * cy + matrix[4];
        const py = matrix[1] * cx + matrix[3] * cy + matrix[5];
        minX = Math.min(minX, px);
        minY = Math.min(minY, py);
        maxX = Math.max(maxX, px);
        maxY = Math.max(maxY, py);
    }
    return {minX, minY, maxX, maxY};
}

function applyByteEdits(source: Uint8Array, edits: readonly {start: number; end: number; replacement: string}[]): Uint8Array {
    if (!edits.length) return source;
    const encoder = new TextEncoder();
    const encoded = edits.map(edit => ({...edit, bytes: encoder.encode(edit.replacement)}));
    let total = source.length;
    for (const edit of encoded) total += edit.bytes.length - (edit.end - edit.start);
    const result = new Uint8Array(Math.max(0, total));
    let readCursor = 0;
    let writeCursor = 0;
    for (const edit of encoded) {
        const prefix = source.subarray(readCursor, edit.start);
        result.set(prefix, writeCursor);
        writeCursor += prefix.length;
        result.set(edit.bytes, writeCursor);
        writeCursor += edit.bytes.length;
        readCursor = edit.end;
    }
    result.set(source.subarray(readCursor), writeCursor);
    return result;
}

function needsAdvancePreservation(statements: readonly Statement[], currentIndex: number): boolean {
    for (let next = currentIndex + 1; next < statements.length; next += 1) {
        const op = statements[next].op;
        if (REPOSITION_OPS.has(op)) return false;
        if (TEXT_SHOW_OPS.has(op)) return true;
    }
    return false;
}

function numberOperands(operands: readonly Token[], count: number): number[] | null {
    if (operands.length < count) return null;
    const out: number[] = [];
    for (let index = 0; index < count; index += 1) {
        const token = operands[index];
        if (token.kind !== 'number') return null;
        out.push(token.value);
    }
    return out;
}

export function stripPdfContentText(
    contentBytes: Uint8Array,
    options: StripPdfContentOptions,
    depth = 0,
    visitedForms = new Set<string>(),
): StripPdfContentResult {
    const strippedBlockIndexes = new Set<number>();
    const blockColors = new Map<number, PdfRgbColor>();
    const modifiedForms = new Map<string, PdfStrippedFormPatch>();
    const invokedForms = new Set<string>();
    const empty = (ok: boolean): StripPdfContentResult => ({
        ok,
        bytes: contentBytes,
        strippedCount: 0,
        strippedBlockIndexes,
        blockColors,
        modifiedForms,
    });
    const maxDepth = options.maxDepth ?? 8;
    if (depth > maxDepth) return empty(false);
    const statements = tokenizeContentStream(contentBytes);
    if (!statements) return empty(false);

    const preservedRects = options.preservedRects ?? [];
    const targetRects = options.targetRects;
    const matchTextSpan = (mx: number, my: number): {strip: boolean; blockIndex?: number} => {
        if (options.mode === 'keep-inside') {
            const keep = targetRects[0];
            if (!keep) return {strip: true};
            // 与 readingRegionText 保持一致的半开区间，避免跨页切分边界重复或遗漏。
            const inside = mx >= keep.x && mx < keep.x + keep.width && my >= keep.y && my < keep.y + keep.height;
            return {strip: !inside};
        }
        for (const preserved of preservedRects) {
            if (pointInRect(mx, my, preserved, -0.5)) return {strip: false};
        }
        for (const target of targetRects) {
            if (pointInRect(mx, my, target, 1.5)) return {strip: true, blockIndex: target.blockIndex};
        }
        return {strip: false};
    };

    const stack: GraphicsState[] = [];
    let state: GraphicsState = {
        ctm: IDENTITY,
        fillColor: [0, 0, 0],
        fontName: '',
        fontSize: 0,
        leading: 0,
        hScale: 1,
        charSpace: 0,
        wordSpace: 0,
        rise: 0,
    };
    let tm: PdfMat6 = IDENTITY;
    let tlm: PdfMat6 = IDENTITY;
    let strippedCount = 0;
    const edits: Array<{start: number; end: number; replacement: string}> = [];

    const classifyStringAtCurrentTm = (token: StringToken) => {
        const metrics = options.fontMetrics.get(state.fontName) ?? DEFAULT_FONT;
        const raw = decodeStringToken(token);
        const {dx, tjOffset} = measureStringAdvance(raw, metrics, state);
        const combined = multiplyPdfMatrix(options.toPageMatrix, multiplyPdfMatrix(state.ctm, tm));
        const midYShift = state.rise + 0.35 * state.fontSize;
        const sx = combined[4] + combined[2] * midYShift;
        const sy = combined[5] + combined[3] * midYShift;
        const ex = sx + combined[0] * dx;
        const ey = sy + combined[1] * dx;
        const mx = (sx + ex) / 2;
        const my = (sy + ey) / 2;
        const match = matchTextSpan(mx, my);
        // 推进文字矩阵，使同一 TJ 或相邻 Tj 的后续字形起点精确对齐。
        tm = multiplyPdfMatrix(tm, [1, 0, 0, 1, dx, 0]);
        return {dx, tjOffset, match};
    };

    const recordStrip = (blockIndex?: number) => {
        strippedCount += 1;
        if (blockIndex !== undefined) {
            strippedBlockIndexes.add(blockIndex);
            if (!blockColors.has(blockIndex)) blockColors.set(blockIndex, state.fillColor);
        }
    };

    for (let index = 0; index < statements.length; index += 1) {
        const statement = statements[index];
        const {op, operands} = statement;
        if (op === 'q') {
            stack.push({...state});
        } else if (op === 'Q') {
            const restored = stack.pop();
            if (restored) state = restored;
        } else if (op === 'cm') {
            const nums = numberOperands(operands, 6);
            if (nums) state.ctm = multiplyPdfMatrix(state.ctm, nums as unknown as PdfMat6);
        } else if (op === 'g') {
            const nums = numberOperands(operands, 1);
            if (nums) {const v = clamp01(nums[0]); state.fillColor = [v, v, v];}
        } else if (op === 'rg') {
            const nums = numberOperands(operands, 3);
            if (nums) state.fillColor = [clamp01(nums[0]), clamp01(nums[1]), clamp01(nums[2])];
        } else if (op === 'k') {
            const nums = numberOperands(operands, 4);
            if (nums) state.fillColor = cmykToRgb(nums[0], nums[1], nums[2], nums[3]);
        } else if (op === 'sc' || op === 'scn') {
            const nums = operands.filter((token): token is Extract<Token, {kind: 'number'}> => token.kind === 'number').map(token => token.value);
            if (nums.length === 1) {const v = clamp01(nums[0]); state.fillColor = [v, v, v];}
            else if (nums.length === 3) state.fillColor = [clamp01(nums[0]), clamp01(nums[1]), clamp01(nums[2])];
            else if (nums.length === 4) state.fillColor = cmykToRgb(nums[0], nums[1], nums[2], nums[3]);
        } else if (op === 'BT') {
            tm = IDENTITY;
            tlm = IDENTITY;
        } else if (op === 'Tf') {
            const nameToken = operands[0];
            const sizeToken = operands[1];
            if (nameToken?.kind === 'name' && sizeToken?.kind === 'number') {
                state.fontName = nameToken.text;
                state.fontSize = sizeToken.value;
            }
        } else if (op === 'TL' || op === 'Tz' || op === 'Tc' || op === 'Tw' || op === 'Ts') {
            const nums = numberOperands(operands, 1);
            if (nums) {
                if (op === 'TL') state.leading = nums[0];
                else if (op === 'Tz') state.hScale = nums[0] / 100;
                else if (op === 'Tc') state.charSpace = nums[0];
                else if (op === 'Tw') state.wordSpace = nums[0];
                else state.rise = nums[0];
            }
        } else if (op === 'Tm') {
            const nums = numberOperands(operands, 6);
            if (nums) {tm = nums as unknown as PdfMat6; tlm = tm;}
        } else if (op === 'Td' || op === 'TD') {
            const nums = numberOperands(operands, 2);
            if (nums) {
                if (op === 'TD') state.leading = -nums[1];
                tlm = multiplyPdfMatrix(tlm, [1, 0, 0, 1, nums[0], nums[1]]);
                tm = tlm;
            }
        } else if (op === 'T*') {
            tlm = multiplyPdfMatrix(tlm, [1, 0, 0, 1, 0, -state.leading]);
            tm = tlm;
        } else if (op === 'Tj' || op === "'" || op === '"') {
            const stringToken = op === '"' ? operands[2] : operands[0];
            if (op === '"') {
                const nums = numberOperands(operands, 2);
                if (nums) {state.wordSpace = nums[0]; state.charSpace = nums[1];}
            }
            if (op === "'" || op === '"') {
                tlm = multiplyPdfMatrix(tlm, [1, 0, 0, 1, 0, -state.leading]);
                tm = tlm;
            }
            if (stringToken && (stringToken.kind === 'string' || stringToken.kind === 'hex')) {
                const {tjOffset, match} = classifyStringAtCurrentTm(stringToken);
                if (match.strip) {
                    recordStrip(match.blockIndex);
                    const prefix = op === '"'
                        ? `${formatNumber(state.wordSpace)} Tw ${formatNumber(state.charSpace)} Tc T*`
                        : op === "'" ? 'T*' : '';
                    const advance = tjOffset !== 0 && needsAdvancePreservation(statements, index)
                        ? `[${formatNumber(tjOffset)}] TJ` : '';
                    const replacement = [prefix, advance].filter(Boolean).join(' ');
                    edits.push({start: statement.start, end: statement.end, replacement: replacement ? ` ${replacement} ` : ' '});
                }
            }
        } else if (op === 'TJ') {
            const arrayToken = operands[0];
            if (arrayToken?.kind === 'array') {
                const items = arrayToken.items;
                const itemEdits: Array<{start: number; end: number; replacement: string}> = [];
                let stringCount = 0;
                let strippedInArray = 0;
                let totalTjOffset = 0;
                for (const item of items) {
                    if (item.kind === 'number') {
                        const dx = (-item.value / 1000) * state.fontSize * state.hScale;
                        tm = multiplyPdfMatrix(tm, [1, 0, 0, 1, dx, 0]);
                        totalTjOffset += item.value;
                    } else if (item.kind === 'string' || item.kind === 'hex') {
                        stringCount += 1;
                        const {tjOffset, match} = classifyStringAtCurrentTm(item);
                        totalTjOffset += tjOffset;
                        if (match.strip) {
                            strippedInArray += 1;
                            recordStrip(match.blockIndex);
                            itemEdits.push({start: item.start, end: item.end, replacement: ` ${formatNumber(tjOffset)} `});
                        }
                    }
                }
                if (strippedInArray > 0) {
                    if (strippedInArray === stringCount) {
                        const replacement = totalTjOffset !== 0 && needsAdvancePreservation(statements, index)
                            ? ` [${formatNumber(totalTjOffset)}] TJ ` : ' ';
                        edits.push({start: statement.start, end: statement.end, replacement});
                    } else {
                        edits.push(...itemEdits);
                    }
                }
            }
        } else if (op === 'Do' && options.resolveForm) {
            const nameToken = operands[0];
            if (nameToken?.kind === 'name') {
                const form = options.resolveForm(nameToken.text);
                if (form) {
                    const formToPage = multiplyPdfMatrix(options.toPageMatrix, multiplyPdfMatrix(state.ctm, form.matrix));
                    const intersects = !form.bbox || options.mode === 'keep-inside' || targetRects.some(rect => rectIntersects(transformBBox(formToPage, form.bbox!), rect, 1.5));
                    if (intersects) {
                        // 同一表单在同一内容流中被复用两次且需要剔除文字时，不同 CTM 下原地改写会互相污染，直接安全回退。
                        if (visitedForms.has(nameToken.text) || invokedForms.has(nameToken.text)) return empty(false);
                        visitedForms.add(nameToken.text);
                        const nested = stripPdfContentText(form.bytes, {
                            ...options,
                            toPageMatrix: formToPage,
                            fontMetrics: form.fontMetrics,
                            resolveForm: form.resolveForm,
                        }, depth + 1, visitedForms);
                        visitedForms.delete(nameToken.text);
                        if (!nested.ok) return empty(false);
                        if (nested.strippedCount > 0 || nested.modifiedForms.size > 0) {
                            strippedCount += nested.strippedCount;
                            for (const idx of nested.strippedBlockIndexes) strippedBlockIndexes.add(idx);
                            for (const [idx, color] of nested.blockColors) {
                                if (!blockColors.has(idx)) blockColors.set(idx, color);
                            }
                            modifiedForms.set(nameToken.text, {bytes: nested.bytes, nestedForms: nested.modifiedForms});
                        }
                    } else if (modifiedForms.has(nameToken.text)) {
                        return empty(false);
                    }
                    invokedForms.add(nameToken.text);
                }
            }
        }
    }

    return {
        ok: true,
        bytes: applyByteEdits(contentBytes, edits),
        strippedCount,
        strippedBlockIndexes,
        blockColors,
        modifiedForms,
    };
}
