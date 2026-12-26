/**
 * @file src/features/document-translation/core/pdfContentStrip.ts
 * 文件职责：在纯字节层面解析 PDF 页面内容流，按目标区域精确剔除待替换或裁切区外的文本绘制算子，从图形状态提取可靠原文前景色，并扫描存活内容流实际引用的资源名称。
 * 主要内容：实现符合 PDF 内容流语法的词法扫描（支持无压缩及 ASCIIHex/ASCII85 内联图像确定性跳过与字面字符串换行归一）、图形状态栈（q/Q/cm/Tr/cs/颜色/文字状态）与文字矩阵推演；支持 Tj、TJ、'、" 的防粘连原地替换、跨区字符串字符级拆分、3 Tr 不可见 OCR 层剔除不误标视觉擦除、4..7 Tr 裁切文字安全回退，以及资源引用收集。
 * 模块边界：无浏览器、DOM、Canvas 或 pdf-lib 对象依赖的纯算法模块；字体字宽表、色彩空间类型和 Form XObject 解析由服务层注入。
 */

export type PdfMat6 = readonly [number, number, number, number, number, number];
export type PdfRgbColor = readonly [number, number, number];
export type PdfColorSpaceKind = 'gray' | 'rgb' | 'cmyk' | 'other';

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
    /** 字体宽度单位缩放因子；标准字体为 1/1000，Type 3 字体使用 FontMatrix[0] 绝对值。 */
    unitScale?: number;
    widths?: ReadonlyMap<number, number>;
}

export interface PdfContentFormInfo {
    bytes: Uint8Array;
    matrix: PdfMat6;
    bbox?: readonly [number, number, number, number];
    fontMetrics: ReadonlyMap<string, PdfContentFontMetrics>;
    colorSpaceKinds?: ReadonlyMap<string, PdfColorSpaceKind>;
    resolveForm?: (name: string) => PdfContentFormInfo | null;
}

export interface PdfStrippedFormPatch {
    bytes: Uint8Array;
    nestedForms: ReadonlyMap<string, PdfStrippedFormPatch>;
    usedResources?: PdfContentResourceRefs;
    deadTfStripped?: boolean;
}

export interface PdfStripRegionRequest {
    readonly mode: 'erase-inside' | 'keep-inside';
    readonly targetRects: readonly PdfStripRect[];
    readonly preservedRects?: readonly PdfStripRect[];
    readonly pruneUnusedFonts?: boolean;
    /** 仅校验流语法、4..7 Tr 裁切冲突与 Form 复用安全，不分配编辑列表或输出字节（跨页拆分预检）。 */
    readonly validateOnly?: boolean;
}

export interface PdfStripBatchOptions {
    readonly toPageMatrix: PdfMat6;
    readonly fontMetrics: ReadonlyMap<string, PdfContentFontMetrics>;
    readonly colorSpaceKinds?: ReadonlyMap<string, PdfColorSpaceKind>;
    readonly resolveForm?: (name: string) => PdfContentFormInfo | null;
    readonly maxDepth?: number;
    readonly pruneUnusedFonts?: boolean;
}

export interface PdfStripBatchItemResult {
    readonly ok: boolean;
    readonly contentBytes: Uint8Array;
    readonly usedResources?: PdfContentResourceRefs;
    readonly deadTfStripped?: boolean;
    readonly strippedCount: number;
    readonly strippedBlockIndexes: ReadonlySet<number>;
    readonly blockColors: ReadonlyMap<number, PdfRgbColor>;
    readonly modifiedForms: ReadonlyMap<string, PdfStrippedFormPatch>;
}

export interface StripPdfContentBatchResult {
    readonly ok: boolean;
    readonly results: PdfStripBatchItemResult[];
}

export interface StripPdfContentOptions {
    mode: 'erase-inside' | 'keep-inside';
    targetRects: readonly PdfStripRect[];
    preservedRects?: readonly PdfStripRect[];
    toPageMatrix: PdfMat6;
    fontMetrics: ReadonlyMap<string, PdfContentFontMetrics>;
    colorSpaceKinds?: ReadonlyMap<string, PdfColorSpaceKind>;
    resolveForm?: (name: string) => PdfContentFormInfo | null;
    pretokenizedStatements?: readonly PdfContentStatement[];
    maxDepth?: number;
    pruneUnusedFonts?: boolean;
}

export interface StripPdfContentResult {
    ok: boolean;
    bytes: Uint8Array;
    strippedCount: number;
    strippedBlockIndexes: ReadonlySet<number>;
    blockColors: ReadonlyMap<number, PdfRgbColor>;
    modifiedForms: ReadonlyMap<string, PdfStrippedFormPatch>;
    usedResources?: PdfContentResourceRefs;
    deadTfStripped?: boolean;
}

export interface PdfContentResourceRefs {
    fonts: Set<string>;
    xObjects: Set<string>;
    extGStates: Set<string>;
    colorSpaces: Set<string>;
    patterns: Set<string>;
    shadings: Set<string>;
    properties: Set<string>;
}

type StringToken = {kind: 'string' | 'hex'; start: number; end: number; text: string};

type Token =
    | StringToken
    | {kind: 'name' | 'op'; start: number; end: number; text: string}
    | {kind: 'number'; start: number; end: number; value: number}
    | {kind: 'array'; start: number; end: number; items: Token[]}
    | {kind: 'dict'; start: number; end: number};

export interface PdfContentStatement {
    op: string;
    operands: Token[];
    start: number;
    end: number;
}

interface GraphicsState {
    ctm: PdfMat6;
    fillColorSpace: PdfColorSpaceKind;
    fillColor: PdfRgbColor;
    fillColorReliable: boolean;
    textRenderingMode: number;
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
const DEVICE_COLOR_SPACES: Readonly<Record<string, PdfColorSpaceKind>> = {
    DeviceGray: 'gray',
    CalGray: 'gray',
    DeviceRGB: 'rgb',
    CalRGB: 'rgb',
    DeviceCMYK: 'cmyk',
};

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

const BYTE_CLASS = new Uint8Array(256);
for (const b of [0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]) BYTE_CLASS[b] = 1;
for (const b of [0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]) BYTE_CLASS[b] = 2;

const HEX_NIBBLE = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i += 1) HEX_NIBBLE[0x30 + i] = i;
for (let i = 0; i < 6; i += 1) {
    HEX_NIBBLE[0x41 + i] = 10 + i;
    HEX_NIBBLE[0x61 + i] = 10 + i;
}

const UTF8_ENCODER = new TextEncoder();

function isWhitespace(byte: number): boolean {
    return BYTE_CLASS[byte] === 1;
}

function isDelimiter(byte: number): boolean {
    return BYTE_CLASS[byte] === 2;
}

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
    const length = end - start;
    if (length <= 16) {
        let out = '';
        for (let index = start; index < end; index += 1) out += String.fromCharCode(bytes[index]!);
        return out;
    }
    let out = '';
    for (let offset = start; offset < end; offset += 8192) {
        out += String.fromCharCode.apply(null, bytes.subarray(offset, Math.min(end, offset + 8192)) as unknown as number[]);
    }
    return out;
}

function tryParsePdfNumber(bytes: Uint8Array, start: number, end: number): number | null {
    let idx = start;
    let sign = 1;
    const first = bytes[idx];
    if (first === 0x2d) { sign = -1; idx += 1; }
    else if (first === 0x2b) { idx += 1; }
    let intVal = 0;
    let digits = 0;
    let hasDot = false;
    while (idx < end) {
        const b = bytes[idx];
        if (b >= 0x30 && b <= 0x39) {
            digits += 1;
            if (!hasDot && digits <= 15) intVal = intVal * 10 + (b - 0x30);
            idx += 1;
        } else if (b === 0x2e && !hasDot) {
            hasDot = true;
            idx += 1;
        } else {
            return null;
        }
    }
    if (digits === 0) return null;
    if (!hasDot && digits <= 15) return sign * intVal;
    return Number(asciiSlice(bytes, start, end));
}

function clamp01(value: number): number {
    return Math.max(0, Math.min(1, value));
}

function cmykToRgb(c: number, m: number, y: number, k: number): PdfRgbColor {
    const cc = clamp01(c), mm = clamp01(m), yy = clamp01(y), kk = clamp01(k);
    return [(1 - cc) * (1 - kk), (1 - mm) * (1 - kk), (1 - yy) * (1 - kk)];
}

function isEiBoundary(bytes: Uint8Array, position: number): boolean {
    if (position + 2 > bytes.length || bytes[position] !== 0x45 || bytes[position + 1] !== 0x49) return false;
    const after = position + 2;
    return after === bytes.length || isWhitespace(bytes[after]) || isDelimiter(bytes[after]);
}

function inlineImageColorComponents(csToken: Token | undefined, imageMask: boolean): number | null {
    if (imageMask) return 1;
    if (!csToken || csToken.kind !== 'name') return null;
    if (csToken.text === 'G' || csToken.text === 'DeviceGray') return 1;
    if (csToken.text === 'RGB' || csToken.text === 'DeviceRGB') return 3;
    if (csToken.text === 'CMYK' || csToken.text === 'DeviceCMYK') return 4;
    return null;
}

export function tokenizePdfContentStream(bytes: Uint8Array): PdfContentStatement[] | null {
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
        if (BYTE_CLASS[byte] === 2) return null;
        while (position < length && BYTE_CLASS[bytes[position]] === 0) position += 1;
        if ((byte >= 0x30 && byte <= 0x39) || byte === 0x2d || byte === 0x2b || byte === 0x2e) {
            const parsed = tryParsePdfNumber(bytes, start, position);
            if (parsed !== null) return {kind: 'number', start, end: position, value: parsed};
        }
        return {kind: 'op', start, end: position, text: asciiSlice(bytes, start, position)};
    };

    /** 仅对长度确定（无压缩）或含明确 EOD 标记（ASCIIHex/ASCII85）的内联图像执行跳过，其余回退以防误切。 */
    const skipDeterministicInlineImage = (): boolean => {
        const entries = new Map<string, Token>();
        while (true) {
            skipIgnored();
            if (position >= length) return false;
            const key = readToken();
            if (!key) return false;
            if (key.kind === 'op' && key.text === 'ID') break;
            if (key.kind !== 'name') return false;
            skipIgnored();
            if (position >= length) return false;
            const value = readToken();
            if (!value) return false;
            entries.set(key.text, value);
        }
        if (position >= length || !isWhitespace(bytes[position])) return false;
        if (bytes[position] === 0x0d && bytes[position + 1] === 0x0a) position += 2;
        else position += 1;

        const filterToken = entries.get('F') ?? entries.get('Filter');
        const filterName = filterToken?.kind === 'name'
            ? filterToken.text
            : filterToken?.kind === 'array' && filterToken.items.length === 1 && filterToken.items[0].kind === 'name'
                ? filterToken.items[0].text
                : filterToken ? '__unsupported__' : undefined;

        if (filterName === 'AHx' || filterName === 'ASCIIHexDecode') {
            while (position < length && bytes[position] !== 0x3e) position += 1;
            if (position >= length) return false;
            position += 1;
        } else if (filterName === 'A85' || filterName === 'ASCII85Decode') {
            while (position + 1 < length && !(bytes[position] === 0x7e && bytes[position + 1] === 0x3e)) position += 1;
            if (position + 1 >= length) return false;
            position += 2;
        } else if (!filterName) {
            const widthToken = entries.get('W') ?? entries.get('Width');
            const heightToken = entries.get('H') ?? entries.get('Height');
            if (widthToken?.kind !== 'number' || heightToken?.kind !== 'number') return false;
            const width = widthToken.value, height = heightToken.value;
            if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return false;
            const maskToken = entries.get('IM') ?? entries.get('ImageMask');
            const imageMask = maskToken?.kind === 'op' && maskToken.text === 'true';
            const bpcToken = entries.get('BPC') ?? entries.get('BitsPerComponent');
            const bpc = bpcToken?.kind === 'number' ? bpcToken.value : (imageMask ? 1 : 8);
            if (![1, 2, 4, 8, 16].includes(bpc)) return false;
            const components = inlineImageColorComponents(entries.get('CS') ?? entries.get('ColorSpace'), imageMask);
            if (!components) return false;
            const dataBytes = Math.ceil((width * components * bpc) / 8) * height;
            if (position + dataBytes > length) return false;
            position += dataBytes;
        } else {
            return false;
        }

        while (position < length && isWhitespace(bytes[position])) position += 1;
        if (!isEiBoundary(bytes, position)) return false;
        position += 2;
        return true;
    };

    const statements: PdfContentStatement[] = [];
    let operands: Token[] = [];
    while (true) {
        skipIgnored();
        if (position >= length) break;
        const token = readToken();
        if (!token) return null;
        if (token.kind === 'op' && token.text !== 'true' && token.text !== 'false' && token.text !== 'null') {
            if (token.text === 'BI') {
                const start = operands.length ? operands[0].start : token.start;
                operands = [];
                if (!skipDeterministicInlineImage()) return null;
                statements.push({op: 'BI', operands: [], start, end: position});
                continue;
            }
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

/** 扫描已解析内容流语句中实际引用的 PDF 资源名称；仅当字体确实被文字绘制或子表单调用使用时才标记为存活。 */
export function collectPdfContentResourceRefs(statements: readonly PdfContentStatement[]): PdfContentResourceRefs {
    const refs: PdfContentResourceRefs = {
        fonts: new Set(),
        xObjects: new Set(),
        extGStates: new Set(),
        colorSpaces: new Set(),
        patterns: new Set(),
        shadings: new Set(),
        properties: new Set(),
    };
    const fontStack: string[] = [];
    let currentFont = '';
    for (const {op, operands} of statements) {
        if (op === 'q') {
            fontStack.push(currentFont);
        } else if (op === 'Q') {
            currentFont = fontStack.pop() ?? '';
        } else if (op === 'Tf') {
            const first = operands[0];
            if (first?.kind === 'name') currentFont = first.text;
        } else if (TEXT_SHOW_OPS.has(op)) {
            if (currentFont) refs.fonts.add(currentFont);
        } else if (op === 'Do') {
            const first = operands[0];
            if (first?.kind === 'name') refs.xObjects.add(first.text);
            // 子 Form XObject 可能继承当前图形状态中的字体。
            if (currentFont) refs.fonts.add(currentFont);
        } else if (op === 'gs') {
            const first = operands[0];
            if (first?.kind === 'name') refs.extGStates.add(first.text);
        } else if (op === 'cs' || op === 'CS') {
            const first = operands[0];
            if (first?.kind === 'name' && !(first.text in DEVICE_COLOR_SPACES) && first.text !== 'Pattern') {
                refs.colorSpaces.add(first.text);
            }
        } else if (op === 'scn' || op === 'SCN') {
            const last = operands.at(-1);
            if (last?.kind === 'name') refs.patterns.add(last.text);
        } else if (op === 'sh') {
            const first = operands[0];
            if (first?.kind === 'name') refs.shadings.add(first.text);
        } else if (op === 'BDC' || op === 'DP') {
            const second = operands[1];
            if (second?.kind === 'name') refs.properties.add(second.text);
        }
    }
    return refs;
}

/** 移除内容流中已无任何存活文字绘制算子引用的死 Tf 语句，避免裁剪资源后产生悬空字体引用告警。 */
export function stripUnusedFontOperators(
    contentBytes: Uint8Array,
    statements: readonly PdfContentStatement[],
    liveFonts: ReadonlySet<string>,
): Uint8Array {
    const edits: Array<{start: number; end: number; replacement: string}> = [];
    for (const statement of statements) {
        if (statement.op !== 'Tf') continue;
        const nameToken = statement.operands[0];
        if (nameToken?.kind === 'name' && !liveFonts.has(nameToken.text)) {
            edits.push({start: statement.start, end: statement.end, replacement: ''});
        }
    }
    return applyByteEdits(contentBytes, edits);
}

function decodePdfLiteralString(text: string): Uint8Array {
    const out: number[] = [];
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code === 0x0d) {
            if (text.charCodeAt(index + 1) === 0x0a) index += 1;
            out.push(0x0a);
            continue;
        }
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
    const out = new Uint8Array((text.length + 1) >>> 1);
    let outLen = 0;
    let high = -1;
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code <= 0x20 && BYTE_CLASS[code] === 1) continue;
        const raw = code < 128 ? HEX_NIBBLE[code] : -1;
        const nibble = raw >= 0 ? raw : 0;
        if (high < 0) high = nibble;
        else { out[outLen++] = (high << 4) | nibble; high = -1; }
    }
    if (high >= 0) out[outLen++] = high << 4;
    return outLen === out.length ? out : out.subarray(0, outLen);
}

function decodeStringToken(token: StringToken): Uint8Array {
    return token.kind === 'string' ? decodePdfLiteralString(token.text) : decodePdfHexString(token.text);
}

function encodePdfHexBytes(bytes: readonly number[]): string {
    let hex = '<';
    for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
    return `${hex}>`;
}

function measureCodeAdvance(
    code: number,
    metrics: PdfContentFontMetrics,
    state: GraphicsState,
): {dx: number; tjOffset: number} {
    const unitScale = metrics.unitScale ?? 0.001;
    const rawWidth = metrics.widths?.get(code) ?? metrics.defaultWidth;
    const widthThousand = rawWidth * (unitScale * 1000);
    const spaceAdvance = state.charSpace + (!metrics.twoByte && code === 0x20 ? state.wordSpace : 0);
    const dx = ((widthThousand / 1000) * state.fontSize + spaceAdvance) * state.hScale;
    const tjOffset = state.fontSize !== 0 ? -(widthThousand + (spaceAdvance * 1000) / state.fontSize) : 0;
    return {dx, tjOffset};
}

function measureStringAdvance(
    raw: Uint8Array,
    metrics: PdfContentFontMetrics,
    state: GraphicsState,
): {dx: number; tjOffset: number} {
    const fontSize = state.fontSize;
    const hScale = state.hScale;
    const scaleFactor = (metrics.unitScale ?? 0.001) * 1000;
    let totalWidthThousand = 0;
    let totalSpaceAdvance = 0;
    if (metrics.twoByte) {
        for (let index = 0; index + 1 < raw.length; index += 2) {
            const code = (raw[index] << 8) | raw[index + 1];
            totalWidthThousand += (metrics.widths?.get(code) ?? metrics.defaultWidth) * scaleFactor;
            totalSpaceAdvance += state.charSpace;
        }
    } else {
        for (let index = 0; index < raw.length; index += 1) {
            const code = raw[index];
            totalWidthThousand += (metrics.widths?.get(code) ?? metrics.defaultWidth) * scaleFactor;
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

function isTokenChar(byte: number): boolean {
    return BYTE_CLASS[byte] === 0;
}

/** 边界安全拼接替换片段，避免紧凑内容流（如 [(Keep)50(Erase)-20]TJ 或 Tm(Erase)'）在原地替换后发生词法粘连。 */
function applyByteEdits(source: Uint8Array, edits: readonly {start: number; end: number; replacement: string}[]): Uint8Array {
    if (!edits.length) return source;
    const encoded = edits.map(edit => {
        const prevByte = edit.start > 0 ? source[edit.start - 1] : 0x20;
        const nextByte = edit.end < source.length ? source[edit.end] : 0x20;
        let text = edit.replacement;
        if (text) {
            if (isTokenChar(prevByte) && isTokenChar(text.charCodeAt(0))) text = ` ${text}`;
            if (isTokenChar(nextByte) && isTokenChar(text.charCodeAt(text.length - 1))) text = `${text} `;
        }
        return {...edit, bytes: UTF8_ENCODER.encode(text)};
    });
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

type TextEdit = {start: number; end: number; replacement: string};
type TfStatementRecord = {start: number; end: number; fontName: string};

const EMPTY_BYTES = new Uint8Array(0);

/** O(S) 反向预扫描：判断每条语句之后在下一个重定位算子前是否仍存在文本绘制算子。 */
function computeNeedsAdvancePreservation(statements: readonly PdfContentStatement[]): Uint8Array {
    const flags = new Uint8Array(statements.length);
    let seenTextShow = 0;
    for (let index = statements.length - 1; index >= 0; index -= 1) {
        flags[index] = seenTextShow;
        const op = statements[index].op;
        if (REPOSITION_OPS.has(op)) seenTextShow = 0;
        else if (TEXT_SHOW_OPS.has(op)) seenTextShow = 1;
    }
    return flags;
}

function mergeDeadTfEdits(
    edits: readonly TextEdit[],
    tfStatements: readonly TfStatementRecord[],
    liveFonts: ReadonlySet<string>,
): readonly TextEdit[] {
    if (!tfStatements.length) return edits;
    let merged: TextEdit[] | undefined;
    let editIndex = 0;
    for (const tf of tfStatements) {
        if (liveFonts.has(tf.fontName)) continue;
        merged ??= [];
        while (editIndex < edits.length && edits[editIndex].start < tf.start) {
            merged.push(edits[editIndex++]);
        }
        merged.push({start: tf.start, end: tf.end, replacement: ''});
    }
    if (!merged) return edits;
    while (editIndex < edits.length) merged.push(edits[editIndex++]);
    return merged;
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

function buildRectYIndex(rects: readonly PdfStripRect[], pad: number): Map<number, PdfStripRect[]> | null {
    if (rects.length < 8) return null;
    const buckets = new Map<number, PdfStripRect[]>();
    for (const rect of rects) {
        const minB = Math.floor((rect.y - pad) / 32);
        const maxB = Math.floor((rect.y + rect.height + pad) / 32);
        for (let b = minB; b <= maxB; b += 1) {
            let list = buckets.get(b);
            if (!list) {
                list = [];
                buckets.set(b, list);
            }
            list.push(rect);
        }
    }
    return buckets;
}

interface RegionContext {
    readonly req: PdfStripRegionRequest;
    readonly mode: 'erase-inside' | 'keep-inside';
    readonly validateOnly: boolean;
    readonly pruneUnusedFonts: boolean;
    readonly targetRects: readonly PdfStripRect[];
    readonly preservedRects: readonly PdfStripRect[];
    readonly preservedIndex: Map<number, PdfStripRect[]> | null;
    readonly targetIndex: Map<number, PdfStripRect[]> | null;
    readonly strippedBlockIndexes: Set<number>;
    readonly blockColors: Map<number, PdfRgbColor>;
    readonly modifiedForms: Map<string, PdfStrippedFormPatch>;
    readonly invokedForms: Set<string>;
    readonly liveFonts: Set<string>;
    readonly edits: TextEdit[];
    ok: boolean;
    strippedCount: number;
    matchTextSpan(mx: number, my: number): {strip: boolean; blockIndex?: number};
}

function createRegionContext(req: PdfStripRegionRequest, defaultPruneUnusedFonts: boolean): RegionContext {
    const preservedRects = req.preservedRects ?? [];
    const targetRects = req.targetRects;
    const preservedIndex = req.mode === 'erase-inside' ? buildRectYIndex(preservedRects, -0.5) : null;
    const targetIndex = req.mode === 'erase-inside' ? buildRectYIndex(targetRects, 1.5) : null;
    const matchTextSpan = (mx: number, my: number): {strip: boolean; blockIndex?: number} => {
        if (req.mode === 'keep-inside') {
            const keep = targetRects[0];
            if (!keep) return {strip: true};
            // 与 readingRegionText 保持一致的半开区间，避免跨页切分边界重复或遗漏。
            const inside = mx >= keep.x && mx < keep.x + keep.width && my >= keep.y && my < keep.y + keep.height;
            return {strip: !inside};
        }
        const bucket = Math.floor(my / 32);
        const preservedList = preservedIndex ? preservedIndex.get(bucket) : preservedRects;
        if (preservedList) {
            for (const preserved of preservedList) {
                if (pointInRect(mx, my, preserved, -0.5)) return {strip: false};
            }
        }
        const targetList = targetIndex ? targetIndex.get(bucket) : targetRects;
        if (targetList) {
            for (const target of targetList) {
                if (pointInRect(mx, my, target, 1.5)) return {strip: true, blockIndex: target.blockIndex};
            }
        }
        return {strip: false};
    };
    return {
        req,
        mode: req.mode,
        validateOnly: Boolean(req.validateOnly),
        pruneUnusedFonts: req.pruneUnusedFonts ?? defaultPruneUnusedFonts,
        targetRects,
        preservedRects,
        preservedIndex,
        targetIndex,
        strippedBlockIndexes: new Set<number>(),
        blockColors: new Map<number, PdfRgbColor>(),
        modifiedForms: new Map<string, PdfStrippedFormPatch>(),
        invokedForms: new Set<string>(),
        liveFonts: new Set<string>(),
        edits: [],
        ok: true,
        strippedCount: 0,
        matchTextSpan,
    };
}

function emptyBatchItem(bytes: Uint8Array, ok: boolean): PdfStripBatchItemResult {
    return {
        ok,
        contentBytes: bytes,
        strippedCount: 0,
        strippedBlockIndexes: new Set(),
        blockColors: new Map(),
        modifiedForms: new Map(),
    };
}

function classifyForRegion(
    ctx: RegionContext,
    raw: Uint8Array,
    metrics: PdfContentFontMetrics,
    state: GraphicsState,
    combined: PdfMat6,
    sx: number,
    sy: number,
    mx: number,
    my: number,
    ex: number,
    ey: number,
    dx: number,
    tjOffset: number,
): {
    dx: number;
    tjOffset: number;
    kind: 'keep' | 'strip' | 'split' | 'abort';
    blockIndex?: number;
    splitParts?: string[];
    splitBlockIndexes?: number[];
} {
    const startMatch = ctx.matchTextSpan(sx, sy);
    const endMatch = ctx.matchTextSpan(ex, ey);
    const midMatch = ctx.matchTextSpan(mx, my);
    const step = metrics.twoByte ? 2 : 1;
    const codeCount = Math.floor(raw.length / step);
    if (codeCount >= 2 && (startMatch.strip !== endMatch.strip || startMatch.strip !== midMatch.strip)) {
        // 跨界长串按字形逐个判定，避免同一行中半段正文半段公式被整体误删或漏删。
        const splitParts: string[] = [];
        const splitBlockIndexes: number[] = [];
        let keptBytes: number[] = [];
        let pendingOffset = 0;
        let cursorDx = 0;
        let anyStripped = false;
        let anyKept = false;
        const flushKept = () => {
            if (keptBytes.length) {
                splitParts.push(encodePdfHexBytes(keptBytes));
                keptBytes = [];
            }
        };
        const flushOffset = () => {
            if (pendingOffset !== 0) {
                splitParts.push(formatNumber(pendingOffset));
                pendingOffset = 0;
            }
        };
        for (let index = 0; index + step <= raw.length; index += step) {
            const code = step === 2 ? (raw[index] << 8) | raw[index + 1] : raw[index];
            const charAdvance = measureCodeAdvance(code, metrics, state);
            const cx = sx + combined[0] * (cursorDx + charAdvance.dx / 2);
            const cy = sy + combined[1] * (cursorDx + charAdvance.dx / 2);
            const charMatch = ctx.matchTextSpan(cx, cy);
            cursorDx += charAdvance.dx;
            if (charMatch.strip) {
                if (state.textRenderingMode >= 4) return {dx, tjOffset, kind: 'abort'};
                anyStripped = true;
                flushKept();
                pendingOffset += charAdvance.tjOffset;
                if (charMatch.blockIndex !== undefined) splitBlockIndexes.push(charMatch.blockIndex);
            } else {
                anyKept = true;
                flushOffset();
                if (step === 2) keptBytes.push(raw[index], raw[index + 1]);
                else keptBytes.push(raw[index]);
            }
        }
        flushKept();
        flushOffset();
        if (anyStripped && anyKept) {
            return {dx, tjOffset, kind: 'split', splitParts, splitBlockIndexes};
        }
        if (anyStripped) {
            return {dx, tjOffset, kind: 'strip', blockIndex: splitBlockIndexes[0] ?? midMatch.blockIndex};
        }
        return {dx, tjOffset, kind: 'keep'};
    }

    if (midMatch.strip) {
        if (state.textRenderingMode >= 4) return {dx, tjOffset, kind: 'abort'};
        return {dx, tjOffset, kind: 'strip', blockIndex: midMatch.blockIndex};
    }
    return {dx, tjOffset, kind: 'keep'};
}

function recordRegionStrip(ctx: RegionContext, state: GraphicsState, blockIndex?: number): void {
    ctx.strippedCount += 1;
    // 3 Tr（不可见 OCR 文字层）需清除幽灵文字，但不能标记视觉原文已被擦除，保证扫描页仍执行底色遮罩与取色。
    if (state.textRenderingMode === 3) return;
    if (blockIndex !== undefined) {
        ctx.strippedBlockIndexes.add(blockIndex);
        if (state.fillColorReliable && !ctx.blockColors.has(blockIndex)) {
            ctx.blockColors.set(blockIndex, state.fillColor);
        }
    }
}

function runStripBatch(
    contentBytes: Uint8Array,
    regions: readonly PdfStripRegionRequest[],
    options: PdfStripBatchOptions,
    pretokenizedStatements: readonly PdfContentStatement[] | undefined,
    depth: number,
    visitedForms: Set<string>,
): StripPdfContentBatchResult {
    if (!regions.length) return {ok: true, results: []};
    const maxDepth = options.maxDepth ?? 8;
    if (depth > maxDepth) {
        return {ok: false, results: regions.map(req => emptyBatchItem(req.validateOnly ? EMPTY_BYTES : contentBytes, false))};
    }
    const statements = pretokenizedStatements ?? tokenizePdfContentStream(contentBytes);
    if (!statements) {
        return {ok: false, results: regions.map(req => emptyBatchItem(req.validateOnly ? EMPTY_BYTES : contentBytes, false))};
    }

    const defaultPruneUnusedFonts = options.pruneUnusedFonts ?? false;
    const contexts = regions.map(req => createRegionContext(req, defaultPruneUnusedFonts));
    const needsAdvance = computeNeedsAdvancePreservation(statements);
    const needResourceCollection = contexts.some(ctx => !ctx.validateOnly);

    const sharedXObjects = new Set<string>();
    const sharedExtGStates = new Set<string>();
    const sharedColorSpaces = new Set<string>();
    const sharedPatterns = new Set<string>();
    const sharedShadings = new Set<string>();
    const sharedProperties = new Set<string>();
    const sharedDoFonts = new Set<string>();
    const tfStatements: TfStatementRecord[] = [];
    const refFontStack: string[] = [];
    let refCurrentFont = '';

    const stack: GraphicsState[] = [];
    let state: GraphicsState = {
        ctm: IDENTITY,
        fillColorSpace: 'gray',
        fillColor: [0, 0, 0],
        fillColorReliable: true,
        textRenderingMode: 0,
        fontName: '',
        fontSize: 0,
        leading: 0,
        hScale: 1,
        charSpace: 0,
        wordSpace: 0,
        rise: 0,
    };
    let toPageCtm: PdfMat6 = options.toPageMatrix;
    let tm: PdfMat6 = IDENTITY;
    let tlm: PdfMat6 = IDENTITY;

    const decodeAndMeasure = (token: StringToken) => {
        const metrics = options.fontMetrics.get(state.fontName) ?? DEFAULT_FONT;
        const raw = decodeStringToken(token);
        const {dx, tjOffset} = measureStringAdvance(raw, metrics, state);
        const combined = multiplyPdfMatrix(toPageCtm, tm);
        const midYShift = state.rise + 0.35 * state.fontSize;
        const sx = combined[4] + combined[2] * midYShift;
        const sy = combined[5] + combined[3] * midYShift;
        const ex = sx + combined[0] * dx;
        const ey = sy + combined[1] * dx;
        const mx = (sx + ex) / 2;
        const my = (sy + ey) / 2;
        // 推进文字矩阵，使同一 TJ 或相邻 Tj 的后续字形起点精确对齐。
        tm = [tm[0], tm[1], tm[2], tm[3], tm[0] * dx + tm[4], tm[1] * dx + tm[5]];
        return {metrics, raw, dx, tjOffset, combined, sx, sy, ex, ey, mx, my};
    };

    for (let index = 0; index < statements.length; index += 1) {
        const statement = statements[index];
        const {op, operands} = statement;
        if (op === 'q') {
            stack.push({...state});
            if (needResourceCollection) refFontStack.push(refCurrentFont);
        } else if (op === 'Q') {
            const restored = stack.pop();
            if (restored) {
                state = restored;
                toPageCtm = multiplyPdfMatrix(options.toPageMatrix, state.ctm);
            }
            if (needResourceCollection) refCurrentFont = refFontStack.pop() ?? '';
        } else if (op === 'cm') {
            const nums = numberOperands(operands, 6);
            if (nums) {
                state.ctm = multiplyPdfMatrix(state.ctm, nums as unknown as PdfMat6);
                toPageCtm = multiplyPdfMatrix(options.toPageMatrix, state.ctm);
            }
        } else if (op === 'g') {
            const nums = numberOperands(operands, 1);
            if (nums) {
                const v = clamp01(nums[0]);
                state.fillColorSpace = 'gray';
                state.fillColor = [v, v, v];
                state.fillColorReliable = true;
            }
        } else if (op === 'rg') {
            const nums = numberOperands(operands, 3);
            if (nums) {
                state.fillColorSpace = 'rgb';
                state.fillColor = [clamp01(nums[0]), clamp01(nums[1]), clamp01(nums[2])];
                state.fillColorReliable = true;
            }
        } else if (op === 'k') {
            const nums = numberOperands(operands, 4);
            if (nums) {
                state.fillColorSpace = 'cmyk';
                state.fillColor = cmykToRgb(nums[0], nums[1], nums[2], nums[3]);
                state.fillColorReliable = true;
            }
        } else if (op === 'cs') {
            const nameToken = operands[0];
            if (nameToken?.kind === 'name') {
                state.fillColorSpace = DEVICE_COLOR_SPACES[nameToken.text]
                    ?? options.colorSpaceKinds?.get(nameToken.text)
                    ?? 'other';
                state.fillColorReliable = state.fillColorSpace !== 'other';
                if (needResourceCollection && !(nameToken.text in DEVICE_COLOR_SPACES) && nameToken.text !== 'Pattern') {
                    sharedColorSpaces.add(nameToken.text);
                }
            }
        } else if (op === 'CS') {
            const nameToken = operands[0];
            if (needResourceCollection && nameToken?.kind === 'name' && !(nameToken.text in DEVICE_COLOR_SPACES) && nameToken.text !== 'Pattern') {
                sharedColorSpaces.add(nameToken.text);
            }
        } else if (op === 'sc' || op === 'scn') {
            const lastToken = operands.at(-1);
            const hasPatternName = lastToken?.kind === 'name';
            if (op === 'scn' && needResourceCollection && lastToken?.kind === 'name') {
                sharedPatterns.add(lastToken.text);
            }
            if (hasPatternName || state.fillColorSpace === 'other') {
                state.fillColorReliable = false;
            } else {
                const nums = operands.filter((token): token is Extract<Token, {kind: 'number'}> => token.kind === 'number').map(token => token.value);
                if (nums.length === 1) {
                    const v = clamp01(nums[0]);
                    state.fillColor = [v, v, v];
                    state.fillColorReliable = true;
                } else if (nums.length === 3) {
                    state.fillColor = [clamp01(nums[0]), clamp01(nums[1]), clamp01(nums[2])];
                    state.fillColorReliable = true;
                } else if (nums.length === 4) {
                    state.fillColor = cmykToRgb(nums[0], nums[1], nums[2], nums[3]);
                    state.fillColorReliable = true;
                } else {
                    state.fillColorReliable = false;
                }
            }
        } else if (op === 'SCN') {
            const last = operands.at(-1);
            if (needResourceCollection && last?.kind === 'name') sharedPatterns.add(last.text);
        } else if (op === 'gs') {
            const first = operands[0];
            if (needResourceCollection && first?.kind === 'name') sharedExtGStates.add(first.text);
        } else if (op === 'sh') {
            const first = operands[0];
            if (needResourceCollection && first?.kind === 'name') sharedShadings.add(first.text);
        } else if (op === 'BDC' || op === 'DP') {
            const second = operands[1];
            if (needResourceCollection && second?.kind === 'name') sharedProperties.add(second.text);
        } else if (op === 'Tr') {
            const nums = numberOperands(operands, 1);
            if (nums) state.textRenderingMode = nums[0];
        } else if (op === 'BT') {
            tm = IDENTITY;
            tlm = IDENTITY;
        } else if (op === 'Tf') {
            const nameToken = operands[0];
            const sizeToken = operands[1];
            if (nameToken?.kind === 'name') {
                if (needResourceCollection) {
                    refCurrentFont = nameToken.text;
                    tfStatements.push({start: statement.start, end: statement.end, fontName: nameToken.text});
                }
                if (sizeToken?.kind === 'number') {
                    state.fontName = nameToken.text;
                    state.fontSize = sizeToken.value;
                }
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
                const span = decodeAndMeasure(stringToken);
                for (const ctx of contexts) {
                    if (!ctx.ok) continue;
                    if (ctx.validateOnly) {
                        if (state.textRenderingMode >= 4) ctx.ok = false;
                        continue;
                    }
                    const classified = classifyForRegion(ctx, span.raw, span.metrics, state, span.combined, span.sx, span.sy, span.mx, span.my, span.ex, span.ey, span.dx, span.tjOffset);
                    if (classified.kind === 'abort') {ctx.ok = false; continue;}
                    if (classified.kind === 'strip') {
                        recordRegionStrip(ctx, state, classified.blockIndex);
                        const prefix = op === '"'
                            ? `${formatNumber(state.wordSpace)} Tw ${formatNumber(state.charSpace)} Tc T*`
                            : op === "'" ? 'T*' : '';
                        const advance = classified.tjOffset !== 0 && needsAdvance[index]
                            ? `[${formatNumber(classified.tjOffset)}] TJ` : '';
                        const replacement = [prefix, advance].filter(Boolean).join(' ');
                        ctx.edits.push({start: statement.start, end: statement.end, replacement});
                        if (advance && refCurrentFont) ctx.liveFonts.add(refCurrentFont);
                    } else if (classified.kind === 'split') {
                        for (const idx of classified.splitBlockIndexes!) recordRegionStrip(ctx, state, idx);
                        if (!classified.splitBlockIndexes!.length) recordRegionStrip(ctx, state, undefined);
                        const prefix = op === '"'
                            ? `${formatNumber(state.wordSpace)} Tw ${formatNumber(state.charSpace)} Tc T*`
                            : op === "'" ? 'T*' : '';
                        const replacement = [prefix, `[${classified.splitParts!.join(' ')}] TJ`].filter(Boolean).join(' ');
                        ctx.edits.push({start: statement.start, end: statement.end, replacement});
                        if (refCurrentFont) ctx.liveFonts.add(refCurrentFont);
                    } else if (refCurrentFont) {
                        ctx.liveFonts.add(refCurrentFont);
                    }
                }
            } else if (refCurrentFont) {
                for (const ctx of contexts) {
                    if (ctx.ok && !ctx.validateOnly) ctx.liveFonts.add(refCurrentFont);
                }
            }
        } else if (op === 'TJ') {
            const arrayToken = operands[0];
            if (arrayToken?.kind === 'array') {
                const items = arrayToken.items;
                const trackers = contexts.map(ctx => ({
                    ctx,
                    itemEdits: [] as TextEdit[],
                    strippedInArray: 0,
                    partialInArray: 0,
                }));
                let stringCount = 0;
                let totalTjOffset = 0;
                for (const item of items) {
                    if (item.kind === 'number') {
                        const dx = (-item.value / 1000) * state.fontSize * state.hScale;
                        tm = [tm[0], tm[1], tm[2], tm[3], tm[0] * dx + tm[4], tm[1] * dx + tm[5]];
                        totalTjOffset += item.value;
                    } else if (item.kind === 'string' || item.kind === 'hex') {
                        stringCount += 1;
                        const span = decodeAndMeasure(item);
                        totalTjOffset += span.tjOffset;
                        for (const tracker of trackers) {
                            const {ctx} = tracker;
                            if (!ctx.ok) continue;
                            if (ctx.validateOnly) {
                                if (state.textRenderingMode >= 4) ctx.ok = false;
                                continue;
                            }
                            const classified = classifyForRegion(ctx, span.raw, span.metrics, state, span.combined, span.sx, span.sy, span.mx, span.my, span.ex, span.ey, span.dx, span.tjOffset);
                            if (classified.kind === 'abort') {ctx.ok = false; continue;}
                            if (classified.kind === 'strip') {
                                tracker.strippedInArray += 1;
                                recordRegionStrip(ctx, state, classified.blockIndex);
                                tracker.itemEdits.push({start: item.start, end: item.end, replacement: formatNumber(classified.tjOffset)});
                            } else if (classified.kind === 'split') {
                                tracker.partialInArray += 1;
                                for (const idx of classified.splitBlockIndexes!) recordRegionStrip(ctx, state, idx);
                                if (!classified.splitBlockIndexes!.length) recordRegionStrip(ctx, state, undefined);
                                tracker.itemEdits.push({start: item.start, end: item.end, replacement: classified.splitParts!.join(' ')});
                            }
                        }
                    }
                }
                for (const tracker of trackers) {
                    const {ctx} = tracker;
                    if (!ctx.ok || ctx.validateOnly) continue;
                    if (tracker.strippedInArray > 0 || tracker.partialInArray > 0) {
                        if (tracker.strippedInArray === stringCount && tracker.partialInArray === 0) {
                            const replacement = totalTjOffset !== 0 && needsAdvance[index]
                                ? `[${formatNumber(totalTjOffset)}] TJ` : '';
                            ctx.edits.push({start: statement.start, end: statement.end, replacement});
                            if (replacement && refCurrentFont) ctx.liveFonts.add(refCurrentFont);
                        } else {
                            ctx.edits.push(...tracker.itemEdits);
                            if (refCurrentFont) ctx.liveFonts.add(refCurrentFont);
                        }
                    } else if (refCurrentFont) {
                        ctx.liveFonts.add(refCurrentFont);
                    }
                }
            } else if (refCurrentFont) {
                for (const ctx of contexts) {
                    if (ctx.ok && !ctx.validateOnly) ctx.liveFonts.add(refCurrentFont);
                }
            }
        } else if (op === 'Do') {
            const nameToken = operands[0];
            if (needResourceCollection) {
                if (nameToken?.kind === 'name') sharedXObjects.add(nameToken.text);
                // 子 Form XObject 可能继承当前图形状态中的字体。
                if (refCurrentFont) sharedDoFonts.add(refCurrentFont);
            }
            if (options.resolveForm && nameToken?.kind === 'name') {
                const form = options.resolveForm(nameToken.text);
                if (form) {
                    const formToPage = multiplyPdfMatrix(options.toPageMatrix, multiplyPdfMatrix(state.ctm, form.matrix));
                    const formBounds = form.bbox ? transformBBox(formToPage, form.bbox) : undefined;
                    const batchContexts: RegionContext[] = [];
                    const batchRequests: PdfStripRegionRequest[] = [];
                    for (const ctx of contexts) {
                        if (!ctx.ok) continue;
                        const intersects = !formBounds || ctx.mode === 'keep-inside' || ctx.targetRects.some(rect => rectIntersects(formBounds, rect, 1.5));
                        if (intersects) {
                            // 同一表单在同一内容流中被复用两次且需要剔除文字时，不同 CTM 下原地改写会互相污染，直接安全回退。
                            if (visitedForms.has(nameToken.text) || ctx.invokedForms.has(nameToken.text)) {
                                ctx.ok = false;
                                continue;
                            }
                            batchContexts.push(ctx);
                            batchRequests.push({...ctx.req, pruneUnusedFonts: ctx.pruneUnusedFonts});
                        } else if (ctx.modifiedForms.has(nameToken.text)) {
                            ctx.ok = false;
                            continue;
                        }
                        ctx.invokedForms.add(nameToken.text);
                    }
                    if (batchContexts.length) {
                        visitedForms.add(nameToken.text);
                        const nested = runStripBatch(form.bytes, batchRequests, {
                            toPageMatrix: formToPage,
                            fontMetrics: form.fontMetrics,
                            colorSpaceKinds: form.colorSpaceKinds,
                            resolveForm: form.resolveForm,
                            maxDepth,
                            pruneUnusedFonts: defaultPruneUnusedFonts,
                        }, undefined, depth + 1, visitedForms);
                        visitedForms.delete(nameToken.text);
                        for (let i = 0; i < batchContexts.length; i += 1) {
                            const ctx = batchContexts[i];
                            const nestedItem = nested.results[i];
                            if (!nestedItem.ok) {
                                ctx.ok = false;
                                continue;
                            }
                            if (ctx.validateOnly) continue;
                            if (nestedItem.strippedCount > 0 || nestedItem.modifiedForms.size > 0) {
                                ctx.strippedCount += nestedItem.strippedCount;
                                for (const idx of nestedItem.strippedBlockIndexes) ctx.strippedBlockIndexes.add(idx);
                                for (const [idx, color] of nestedItem.blockColors) {
                                    if (!ctx.blockColors.has(idx)) ctx.blockColors.set(idx, color);
                                }
                                ctx.modifiedForms.set(nameToken.text, {
                                    bytes: nestedItem.contentBytes,
                                    nestedForms: nestedItem.modifiedForms,
                                    usedResources: nestedItem.usedResources!,
                                    ...(nestedItem.deadTfStripped ? {deadTfStripped: true} : {}),
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    let allOk = true;
    const results: PdfStripBatchItemResult[] = contexts.map(ctx => {
        if (!ctx.ok) {
            allOk = false;
            return emptyBatchItem(ctx.validateOnly ? EMPTY_BYTES : contentBytes, false);
        }
        if (ctx.validateOnly) {
            return emptyBatchItem(EMPTY_BYTES, true);
        }
        for (const fontName of sharedDoFonts) ctx.liveFonts.add(fontName);
        const usedResources: PdfContentResourceRefs = contexts.length === 1
            ? {
                fonts: ctx.liveFonts,
                xObjects: sharedXObjects,
                extGStates: sharedExtGStates,
                colorSpaces: sharedColorSpaces,
                patterns: sharedPatterns,
                shadings: sharedShadings,
                properties: sharedProperties,
            }
            : {
                fonts: ctx.liveFonts,
                xObjects: new Set(sharedXObjects),
                extGStates: new Set(sharedExtGStates),
                colorSpaces: new Set(sharedColorSpaces),
                patterns: new Set(sharedPatterns),
                shadings: new Set(sharedShadings),
                properties: new Set(sharedProperties),
            };
        const finalEdits = ctx.pruneUnusedFonts
            ? mergeDeadTfEdits(ctx.edits, tfStatements, ctx.liveFonts)
            : ctx.edits;
        return {
            ok: true,
            contentBytes: applyByteEdits(contentBytes, finalEdits),
            usedResources,
            ...(ctx.pruneUnusedFonts ? {deadTfStripped: true} : {}),
            strippedCount: ctx.strippedCount,
            strippedBlockIndexes: ctx.strippedBlockIndexes,
            blockColors: ctx.blockColors,
            modifiedForms: ctx.modifiedForms,
        };
    });

    return {ok: allOk, results};
}

/** 单次词法扫描与单次图形状态推演即可完成多区域内容流剔除、资源引用收集及可选死 Tf 清理（无 DOM 依赖，可直接供 Worker 调用）。 */
export function stripPdfContentStreamBatch(
    rawStreamBytes: Uint8Array,
    regions: readonly PdfStripRegionRequest[],
    options: PdfStripBatchOptions,
): StripPdfContentBatchResult {
    return runStripBatch(rawStreamBytes, regions, options, undefined, 0, new Set());
}

export function stripPdfContentText(
    contentBytes: Uint8Array,
    options: StripPdfContentOptions,
    depth = 0,
    visitedForms = new Set<string>(),
): StripPdfContentResult {
    const batch = runStripBatch(
        contentBytes,
        [{
            mode: options.mode,
            targetRects: options.targetRects,
            ...(options.preservedRects !== undefined ? {preservedRects: options.preservedRects} : {}),
            ...(options.pruneUnusedFonts !== undefined ? {pruneUnusedFonts: options.pruneUnusedFonts} : {}),
        }],
        {
            toPageMatrix: options.toPageMatrix,
            fontMetrics: options.fontMetrics,
            colorSpaceKinds: options.colorSpaceKinds,
            resolveForm: options.resolveForm,
            maxDepth: options.maxDepth,
            pruneUnusedFonts: options.pruneUnusedFonts,
        },
        options.pretokenizedStatements,
        depth,
        visitedForms,
    );
    const item = batch.results[0];
    return {
        ok: item.ok,
        bytes: item.contentBytes,
        strippedCount: item.strippedCount,
        strippedBlockIndexes: item.strippedBlockIndexes,
        blockColors: item.blockColors,
        modifiedForms: item.modifiedForms,
        ...(item.usedResources ? {usedResources: item.usedResources} : {}),
        ...(item.deadTfStripped ? {deadTfStripped: true} : {}),
    };
}
