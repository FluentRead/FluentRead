/**
 * @file src/features/document-translation/core/officeSniff.ts
 * 文件职责：基于文件魔数与头部内容特征识别 Office 容器真实格式，并负责文本编码解码与 MHTML 拆包，兼容误命名或伪旧版 Office 文件。
 * 主要内容：提供 sniffOfficeContainer 区分 OLE2、ZIP/OOXML、RTF、MHTML、WordML 2003、SpreadsheetML 2003、HTML 与纯文本分隔表；提供 decodeTextWithCharset 与 extractHtmlFromMhtml 处理 UTF-16/UTF-8/GB18030/Windows-1252 及 Quoted-Printable/Base64。
 * 模块边界：无浏览器或压缩包 I/O 副作用的纯字节嗅探与文本解码模块，不解压 ZIP 或 OLE2 内部流；具体内容解析由各格式解析模块负责。
 */
import {isOle2Signature} from './ole2Cfb';

export type SniffedOfficeKind =
    | 'ole2'
    | 'zip'
    | 'rtf'
    | 'mhtml'
    | 'wordml'
    | 'spreadsheetml'
    | 'html'
    | 'delimited'
    | 'unknown';

export type OfficeExtensionHint = 'doc' | 'ppt' | 'xls' | 'docx' | 'pptx' | 'xlsx';

export function isZipSignature(bytes: Uint8Array): boolean {
    if (bytes.byteLength < 4) return false;
    return bytes[0] === 0x50
        && bytes[1] === 0x4b
        && ((bytes[2] === 0x03 && bytes[3] === 0x04)
            || (bytes[2] === 0x05 && bytes[3] === 0x06)
            || (bytes[2] === 0x07 && bytes[3] === 0x08));
}

export function decodeBytesWithLabel(bytes: Uint8Array, charset: string): string {
    try {
        return new TextDecoder(charset).decode(bytes);
    } catch {
        return new TextDecoder('windows-1252').decode(bytes);
    }
}

/** 按 BOM、显式字符集声明、UTF-8 严格校验与 GB18030/Windows-1252 回退安全解码文本字节。 */
export function decodeOfficeTextBytes(bytes: Uint8Array, preferredCharset?: string): string {
    if (bytes.byteLength >= 2) {
        if (bytes[0] === 0xff && bytes[1] === 0xfe) {
            return new TextDecoder('utf-16le', {ignoreBOM: false}).decode(bytes);
        }
        if (bytes[0] === 0xfe && bytes[1] === 0xff) {
            return new TextDecoder('utf-16be', {ignoreBOM: false}).decode(bytes);
        }
    }
    if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        return new TextDecoder('utf-8').decode(bytes);
    }
    const sample = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.byteLength, 2048)));
    const declaredCharset = preferredCharset
        ?? sample.match(/<\?xml[^>]*\bencoding\s*=\s*["']([^"']+)["']/iu)?.[1]
        ?? sample.match(/charset\s*=\s*["']?\s*([a-z0-9._-]+)/iu)?.[1];
    if (declaredCharset && !/^utf-?8$/iu.test(declaredCharset)) {
        return decodeBytesWithLabel(bytes, declaredCharset);
    }
    try {
        return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    } catch {
        return decodeBytesWithLabel(bytes, 'gb18030');
    }
}

function decodeQuotedPrintable(input: string, charset: string): string {
    const unfolded = input.replace(/=\r?\n/gu, '');
    const bytes: number[] = [];
    for (let index = 0; index < unfolded.length; index += 1) {
        if (unfolded[index] === '=' && index + 2 < unfolded.length) {
            const hex = unfolded.slice(index + 1, index + 3);
            if (/^[0-9a-f]{2}$/iu.test(hex)) {
                bytes.push(Number.parseInt(hex, 16));
                index += 2;
                continue;
            }
        }
        bytes.push(unfolded.charCodeAt(index) & 0xff);
    }
    return decodeOfficeTextBytes(new Uint8Array(bytes), charset);
}

function decodeBase64Bytes(input: string): Uint8Array {
    const clean = input.replace(/\s+/gu, '');
    const binary = globalThis.atob(clean);
    const out = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        out[index] = binary.charCodeAt(index);
    }
    return out;
}

/** 从 Word/Excel 导出的 MHTML（multipart/related）中提取并解码主 HTML 部件。 */
export function extractHtmlFromMhtml(bytes: Uint8Array): string | undefined {
    const raw = new TextDecoder('latin1').decode(bytes);
    const boundary = raw.match(/boundary\s*=\s*(?:"([^"]+)"|([^\s;]+))/iu);
    if (!boundary) return undefined;
    const delimiter = `--${boundary[1] ?? boundary[2]}`;
    const parts = raw.split(delimiter).slice(1);
    for (const part of parts) {
        if (part.startsWith('--')) break;
        const sep = part.match(/\r?\n\r?\n/u);
        if (!sep || sep.index === undefined) continue;
        const headers = part.slice(0, sep.index);
        if (!/content-type\s*:\s*text\/html/iu.test(headers)) continue;
        const body = part.slice(sep.index + sep[0].length);
        const charset = headers.match(/charset\s*=\s*"?([a-z0-9._-]+)/iu)?.[1] ?? 'utf-8';
        const encoding = headers.match(/content-transfer-encoding\s*:\s*([a-z0-9-]+)/iu)?.[1]?.toLowerCase();
        if (encoding === 'quoted-printable') {
            return decodeQuotedPrintable(body, charset);
        }
        if (encoding === 'base64') {
            try {
                return decodeOfficeTextBytes(decodeBase64Bytes(body), charset);
            } catch {
                return undefined;
            }
        }
        const rawBytes = new Uint8Array(body.length);
        for (let index = 0; index < body.length; index += 1) rawBytes[index] = body.charCodeAt(index) & 0xff;
        return decodeOfficeTextBytes(rawBytes, charset);
    }
    return undefined;
}

function hasBinaryControlByte(bytes: Uint8Array): boolean {
    const limit = Math.min(bytes.byteLength, 4096);
    for (let index = 0; index < limit; index += 1) {
        const value = bytes[index];
        if (value <= 0x08 || value === 0x0b || value === 0x0c || (value >= 0x0e && value <= 0x1f)) {
            return true;
        }
    }
    return false;
}

/** 嗅探字节流的真实容器类型，兼容误命名扩展名与常见 OA/ERP 伪旧版导出文件。 */
export function sniffOfficeContainer(bytes: Uint8Array, extensionHint?: OfficeExtensionHint): SniffedOfficeKind {
    if (bytes.byteLength === 0) return 'unknown';
    if (isOle2Signature(bytes)) return 'ole2';
    if (isZipSignature(bytes)) return 'zip';

    const preview = decodeOfficeTextBytes(bytes.subarray(0, Math.min(bytes.byteLength, 4096)));
    const trimmed = preview.replace(/^\uFEFF/u, '').trimStart();

    if (/^\{\\rtf/iu.test(trimmed)) return 'rtf';
    if (/mime-version\s*:/iu.test(preview) && /content-type\s*:\s*multipart\//iu.test(preview)) {
        return 'mhtml';
    }
    if (/^<\?xml\b/iu.test(trimmed) || /^<w:wordDocument\b/iu.test(trimmed) || /^<Workbook\b/iu.test(trimmed)) {
        if (/progid\s*=\s*["']Word\.Document["']/iu.test(preview)
            || /office\/word\/2003\/wordml/iu.test(preview)
            || /<w:wordDocument\b/iu.test(preview)) {
            return 'wordml';
        }
        if (/progid\s*=\s*["']Excel\.Sheet["']/iu.test(preview)
            || /urn:schemas-microsoft-com:office:spreadsheet/iu.test(preview)
            || (/<Workbook\b/iu.test(preview) && /<Worksheet\b/iu.test(preview))) {
            return 'spreadsheetml';
        }
    }
    if (/^(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+html|<html\b|<head\b|<body\b|<meta\b|<table\b|<div\b|<p\b|<style\b|<xml\b)/iu.test(trimmed)
        && /<(?:html|body|table|tr|td|th|p|div|h[1-6])\b/iu.test(preview)) {
        return 'html';
    }
    if (extensionHint === 'xls' && !hasBinaryControlByte(bytes) && trimmed.length > 0) {
        return 'delimited';
    }
    return 'unknown';
}
