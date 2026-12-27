/**
 * @file src/core/archive/bilingualHtmlArchiver.ts
 * 文件职责：Clean-Room 独立实现零脚本双语单文件 HTML 归档生成器与无损回导解析器，不依赖任何 AGPL 第三方归档代码。
 * 主要内容：提供主动 HTML 安全净化（剥离宿主 `<script>`、`<iframe>`、`<object>`、`<embed>`、`<base>`、内联 `on*` 事件与 `javascript:` 伪协议）、纯 CSS 三态切换（双语对照 / 仅原文 / 仅译文）、高雅纸面阅读排版、亮暗色 `@media (prefers-color-scheme)` 自适应与 `@media print` 打印优化；将批注附录与严格防闭合逃逸的 `application/vnd.fluentread.archive+json` 清单内嵌至单文件 `.html`，并通过 `parseBilingualArchiveHtml` 支持无损回导至文档工作台继续阅读。
 * 模块边界：本文件属于 core 纯算法层，仅执行纯字符串与 UTF-8 字节转换，不发起网络请求、不访问 DOM 或浏览器扩展 API；外部资源抓取消毒由 feature 后台 assetFetcher 负责。
 */

import {decodeHTML} from 'entities/lib/decode.js';
import {hasDistinctTranslation} from '@/src/core/translation/result';
import {escapeHtml} from '@/src/shared/text/htmlEscape';
import {
    BILINGUAL_ARCHIVE_MANIFEST_ID,
    BILINGUAL_ARCHIVE_MANIFEST_MIME,
    BILINGUAL_ARCHIVE_MANIFEST_VERSION,
    parseArchiveManifestJson,
    sanitizeArchiveSourceUrl,
    serializeArchiveManifestJson,
    type ArchiveHighlightItem,
    type ArchiveSegmentRecord,
    type ArchiveSkippedAssetRecord,
    type ArchiveSourceKind,
    type ArchiveViewMode,
    type BilingualArchiveManifestV1,
} from './manifest';

export interface BilingualArchiveLabels {
    readonly bilingual: string;
    readonly source: string;
    readonly translated: string;
    readonly appendixTitle: string;
    readonly sourceLink: string;
}

export const DEFAULT_ARCHIVE_LABELS: BilingualArchiveLabels = Object.freeze({
    bilingual: '双语对照',
    source: '仅原文',
    translated: '仅译文',
    appendixTitle: '精读批注与生词附录',
    sourceLink: '原始来源',
});

export interface BuildBilingualArchiveInput {
    readonly title: string;
    readonly sourceUrl?: string;
    readonly sourceKind: ArchiveSourceKind;
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
    readonly generatorVersion: string;
    readonly capturedAt?: string;
    readonly defaultView?: ArchiveViewMode;
    readonly includeAppendix?: boolean;
    readonly segments: readonly ArchiveSegmentRecord[];
    readonly bodyHtml?: string;
    readonly highlights?: readonly ArchiveHighlightItem[];
    readonly personalCorrectionCount?: number;
    readonly inlinedAssets?: number;
    readonly skippedAssets?: readonly ArchiveSkippedAssetRecord[];
    readonly truncated?: boolean;
    readonly labels?: Partial<BilingualArchiveLabels>;
}

export interface BuildBilingualArchiveResult {
    readonly html: string;
    readonly bytes: Uint8Array;
    readonly manifest: BilingualArchiveManifestV1;
    readonly fileName: string;
}

export interface ParsedBilingualArchive {
    readonly manifest: BilingualArchiveManifestV1;
    readonly segments: readonly ArchiveSegmentRecord[];
    readonly translations: readonly string[];
    readonly highlights: readonly ArchiveHighlightItem[];
}

const ARCHIVE_CSP = "default-src 'none'; script-src 'none'; object-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none';";

const sharedUtf8Encoder = new TextEncoder();
const ARCHIVE_SUFFIX_HTML = '</script>\n</body>\n</html>';
const ARCHIVE_SUFFIX_BYTES = sharedUtf8Encoder.encode(ARCHIVE_SUFFIX_HTML);

/** 仅按 1 遍原生 UTF-8 编码拼接归档字节与回填总字节数，避免大归档二次渲染与二次整文编码。 */
function assembleArchiveOutput(
    prefixHtml: string,
    draftManifestJson: string,
    includeHtml: boolean,
): {readonly html: string; readonly bytes: Uint8Array; readonly totalBytes: number} {
    const prefixBytes = sharedUtf8Encoder.encode(prefixHtml);
    const draftManifestBytes = sharedUtf8Encoder.encode(draftManifestJson);
    const totalBytesToken = '"totalBytes":0';
    const tokenIndex = draftManifestJson.lastIndexOf(totalBytesToken);
    const tokenPrefixLen = '"totalBytes":'.length;
    // "totalBytes":0 占用 1 字节的 '0'；通过不动点计算回填实际位数后的精确总字节数。
    const baseBytes = prefixBytes.byteLength + draftManifestBytes.byteLength + ARCHIVE_SUFFIX_BYTES.byteLength - 1;
    let totalBytes = baseBytes + String(baseBytes).length;
    while (baseBytes + String(totalBytes).length !== totalBytes) {
        totalBytes = baseBytes + String(totalBytes).length;
    }
    const totalBytesText = String(totalBytes);
    const html = includeHtml
        ? `${prefixHtml}${draftManifestJson.slice(0, tokenIndex + tokenPrefixLen)}${totalBytesText}${draftManifestJson.slice(tokenIndex + totalBytesToken.length)}${ARCHIVE_SUFFIX_HTML}`
        : '';

    // stats 尾部（"totalBytes":0,"truncated":bool}}）全为 7-bit ASCII，字节偏移与字符偏移严格一致。
    const tailLength = draftManifestJson.length - tokenIndex;
    const tokenByteOffset = draftManifestBytes.byteLength - tailLength;
    const manifestHead = draftManifestBytes.subarray(0, tokenByteOffset + tokenPrefixLen);
    const manifestTail = draftManifestBytes.subarray(tokenByteOffset + totalBytesToken.length);
    const totalBytesAscii = sharedUtf8Encoder.encode(totalBytesText);

    const bytes = new Uint8Array(
        prefixBytes.byteLength + manifestHead.byteLength + totalBytesAscii.byteLength + manifestTail.byteLength + ARCHIVE_SUFFIX_BYTES.byteLength,
    );
    let offset = 0;
    bytes.set(prefixBytes, offset);
    offset += prefixBytes.byteLength;
    bytes.set(manifestHead, offset);
    offset += manifestHead.byteLength;
    bytes.set(totalBytesAscii, offset);
    offset += totalBytesAscii.byteLength;
    bytes.set(manifestTail, offset);
    offset += manifestTail.byteLength;
    bytes.set(ARCHIVE_SUFFIX_BYTES, offset);
    return {html, bytes, totalBytes};
}
function escapeMultilineHtml(value: string): string {
    return escapeHtml(value).replace(/\r\n?|\n/gu, '<br>');
}

const DANGEROUS_PAIRED_TAGS = new Set(['script', 'iframe', 'object', 'form', 'applet']);
const DANGEROUS_VOID_TAGS = new Set(['base', 'embed']);
const DANGEROUS_URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href']);
const SAFE_URL_SCHEME_RE = /^(?:https?|mailto|tel|ftp):/iu;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico);/iu;
const META_BLOCKED_HTTP_EQUIV_RE = /^(?:refresh|content-security-policy)$/iu;
const EVENT_HANDLER_ATTR_RE = /^on[a-z]+$/iu;

function isSafeArchiveUrl(rawValue: string): boolean {
    const compact = decodeHTML(rawValue).replace(/[\x00-\x20\x7f]+/gu, '');
    if (!compact || compact.startsWith('#') || compact.startsWith('/') || compact.startsWith('?')
        || compact.startsWith('./') || compact.startsWith('../')) {
        return true;
    }
    const colonIndex = compact.indexOf(':');
    if (colonIndex === -1) return true;
    const slashIndex = compact.indexOf('/');
    const queryIndex = compact.indexOf('?');
    const hashIndex = compact.indexOf('#');
    const delimIndex = Math.min(
        slashIndex === -1 ? Infinity : slashIndex,
        queryIndex === -1 ? Infinity : queryIndex,
        hashIndex === -1 ? Infinity : hashIndex,
    );
    if (colonIndex > delimIndex) return true;
    return SAFE_URL_SCHEME_RE.test(compact) || SAFE_DATA_IMAGE_RE.test(compact);
}

function isBlockedMetaHttpEquiv(rawValue: string): boolean {
    const normalized = decodeHTML(rawValue).replace(/[\x00-\x20\x7f]+/gu, '');
    return META_BLOCKED_HTTP_EQUIV_RE.test(normalized);
}

function isAsciiLetter(code: number): boolean {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
    return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45 || code === 58 || code === 95;
}

function isHtmlSpace(code: number): boolean {
    return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

function isAttrSeparator(code: number): boolean {
    return isHtmlSpace(code) || code === 47;
}

function findTagEnd(html: string, from: number): number {
    let quote = 0;
    for (let i = from; i < html.length; i += 1) {
        const code = html.charCodeAt(i);
        if (quote) {
            if (code === quote) quote = 0;
        } else if (code === 34 || code === 39) {
            quote = code;
        } else if (code === 62) {
            return i;
        }
    }
    return -1;
}

function findDangerousCloseEnd(html: string, lowerHtml: string, tagName: string, from: number): number {
    const needle = `</${tagName}`;
    let searchFrom = from;
    while (searchFrom < html.length) {
        const idx = lowerHtml.indexOf(needle, searchFrom);
        if (idx === -1) return html.length;
        const after = idx + needle.length;
        const nextCode = after < html.length ? html.charCodeAt(after) : 0;
        if (nextCode === 62) return after + 1;
        if (isAttrSeparator(nextCode)) {
            const closeEnd = findTagEnd(html, after);
            return closeEnd === -1 ? html.length : closeEnd + 1;
        }
        searchFrom = after;
    }
    return html.length;
}

function sanitizeOpenTag(tagName: string, attrsSource: string, selfClosing: boolean): string {
    let dropMeta = false;
    const keptAttrs: string[] = [];
    let i = 0;
    const len = attrsSource.length;
    while (i < len) {
        while (i < len && isAttrSeparator(attrsSource.charCodeAt(i))) i += 1;
        if (i >= len) break;
        const nameStart = i;
        while (i < len && !isAttrSeparator(attrsSource.charCodeAt(i)) && attrsSource.charCodeAt(i) !== 61) i += 1;
        const rawName = attrsSource.slice(nameStart, i);
        const lowerName = rawName.toLowerCase();
        while (i < len && isHtmlSpace(attrsSource.charCodeAt(i))) i += 1;
        let rawValue = '';
        let unquotedValue = '';
        if (i < len && attrsSource.charCodeAt(i) === 61) {
            const eqStart = i;
            i += 1;
            while (i < len && isHtmlSpace(attrsSource.charCodeAt(i))) i += 1;
            if (i < len && (attrsSource.charCodeAt(i) === 34 || attrsSource.charCodeAt(i) === 39)) {
                const quote = attrsSource.charCodeAt(i);
                const valStart = i + 1;
                const close = attrsSource.indexOf(String.fromCharCode(quote), valStart);
                if (close === -1) {
                    unquotedValue = attrsSource.slice(valStart);
                    i = len;
                } else {
                    unquotedValue = attrsSource.slice(valStart, close);
                    i = close + 1;
                }
                rawValue = attrsSource.slice(eqStart, i);
            } else {
                const valStart = i;
                while (i < len && !isHtmlSpace(attrsSource.charCodeAt(i))) i += 1;
                unquotedValue = attrsSource.slice(valStart, i);
                rawValue = attrsSource.slice(eqStart, i);
            }
        }
        if (EVENT_HANDLER_ATTR_RE.test(lowerName)) continue;
        if (tagName.toLowerCase() === 'meta' && lowerName === 'http-equiv' && isBlockedMetaHttpEquiv(unquotedValue)) {
            dropMeta = true;
            break;
        }
        if (DANGEROUS_URL_ATTRS.has(lowerName) && !isSafeArchiveUrl(unquotedValue)) {
            keptAttrs.push(` ${rawName}="#"`);
            continue;
        }
        keptAttrs.push(` ${rawName}${rawValue}`);
    }
    if (dropMeta) return '';
    return `<${tagName}${keptAttrs.join('')}${selfClosing ? '/>' : '>'}`;
}

/** 单遍 O(N) 剥离宿主 HTML 中的全部可执行脚本、危险嵌入式标签、刷新/CSP 覆盖头、内联事件处理器与危险伪协议。 */
export function stripActiveArchiveHtml(html: string): string {
    const out: string[] = [];
    let lowerHtml: string | undefined;
    const len = html.length;
    let i = 0;
    while (i < len) {
        const lt = html.indexOf('<', i);
        if (lt === -1) {
            out.push(html.slice(i));
            break;
        }
        if (lt > i) out.push(html.slice(i, lt));
        const next = lt + 1 < len ? html.charCodeAt(lt + 1) : 0;
        if (next === 63) {
            lowerHtml ??= html.toLowerCase();
            if (lowerHtml.startsWith('<?xml', lt)) {
                const end = html.indexOf('?>', lt + 5);
                i = end === -1 ? len : end + 2;
                continue;
            }
        } else if (next === 33) {
            lowerHtml ??= html.toLowerCase();
            if (lowerHtml.startsWith('<!doctype', lt)) {
                const end = html.indexOf('>', lt + 9);
                i = end === -1 ? len : end + 1;
                continue;
            }
        } else if (isAsciiLetter(next)) {
            let nameEnd = lt + 2;
            while (nameEnd < len && isTagNameChar(html.charCodeAt(nameEnd))) nameEnd += 1;
            const rawTag = html.slice(lt + 1, nameEnd);
            const tagName = rawTag.toLowerCase();
            const tagEnd = findTagEnd(html, nameEnd);
            if (tagEnd === -1) {
                if (DANGEROUS_PAIRED_TAGS.has(tagName) || DANGEROUS_VOID_TAGS.has(tagName)) break;
                out.push(html.slice(lt));
                break;
            }
            let innerEnd = tagEnd;
            while (innerEnd > nameEnd && isHtmlSpace(html.charCodeAt(innerEnd - 1))) innerEnd -= 1;
            const selfClosing = innerEnd > nameEnd && html.charCodeAt(innerEnd - 1) === 47;
            if (selfClosing) innerEnd -= 1;
            if (DANGEROUS_VOID_TAGS.has(tagName)) {
                i = tagEnd + 1;
                continue;
            }
            if (DANGEROUS_PAIRED_TAGS.has(tagName)) {
                if (selfClosing) {
                    i = tagEnd + 1;
                } else {
                    lowerHtml ??= html.toLowerCase();
                    i = findDangerousCloseEnd(html, lowerHtml, tagName, tagEnd + 1);
                }
                continue;
            }
            const attrsSource = html.slice(nameEnd, innerEnd);
            out.push(sanitizeOpenTag(rawTag, attrsSource, selfClosing));
            i = tagEnd + 1;
            continue;
        }
        out.push('<');
        i = lt + 1;
    }
    return out.join('');
}

/** 生成零脚本三态切换、纸面阅读排版、亮暗自适应与打印优化的内联 CSS。 */
export function buildZeroScriptArchiveCss(): string {
    return `
:root {
  color-scheme: light dark;
  --fr-bg: #f6f7fa;
  --fr-paper: #ffffff;
  --fr-surface: #f7f8fb;
  --fr-ink: #172033;
  --fr-source: #30384a;
  --fr-muted: #5d6678;
  --fr-line: #e7eaf1;
  --fr-accent: #d4235a;
  --fr-accent-soft: #fff0f5;
  --fr-font-sans: Inter, "SF Pro Text", "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
  --fr-font-serif: "Noto Serif SC", "Songti SC", Georgia, "Times New Roman", serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --fr-bg: #14171c;
    --fr-paper: #1c2028;
    --fr-surface: #232833;
    --fr-ink: #f1f3f7;
    --fr-source: #d0d7e6;
    --fr-muted: #a5aebf;
    --fr-line: #2f3542;
    --fr-accent: #ff85ab;
    --fr-accent-soft: rgba(244, 101, 144, .16);
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--fr-bg); color: var(--fr-ink); font-family: var(--fr-font-sans); line-height: 1.75; }
.fr-view-radio { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.fr-toolbar { position: sticky; top: 0; z-index: 10; display: flex; flex-wrap: nowrap; align-items: center; justify-content: space-between; gap: 16px; min-height: 54px; padding: 10px 24px; background: var(--fr-paper); border-bottom: 1px solid var(--fr-line); }
.fr-brand { display: flex; align-items: baseline; gap: 10px; flex: 1 1 0; min-width: 0; overflow: hidden; }
.fr-brand strong { flex-shrink: 0; font-size: 14px; font-weight: 700; letter-spacing: -.01em; color: var(--fr-accent); white-space: nowrap; }
.fr-brand span { flex: 1 1 auto; min-width: 0; font-size: 13px; color: var(--fr-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fr-mode-switch { display: inline-flex; flex-shrink: 0; align-items: center; padding: 3px; border: 1px solid var(--fr-line); border-radius: 10px; background: var(--fr-surface); gap: 2px; }
.fr-mode-label { display: inline-flex; align-items: center; height: 28px; padding: 0 12px; border-radius: 7px; font-size: 13px; font-weight: 500; color: var(--fr-muted); white-space: nowrap; cursor: pointer; user-select: none; transition: background-color 140ms ease, color 140ms ease; }
.fr-mode-label:hover { color: var(--fr-ink); }
#fr-mode-bilingual:checked ~ .fr-toolbar label[for="fr-mode-bilingual"],
#fr-mode-source:checked ~ .fr-toolbar label[for="fr-mode-source"],
#fr-mode-translated:checked ~ .fr-toolbar label[for="fr-mode-translated"] {
  background: var(--fr-paper);
  color: var(--fr-accent);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(23, 32, 51, .08);
}
.fr-archive-shell { max-width: 960px; margin: 28px auto 64px; padding: 44px 52px; background: var(--fr-paper); border: 1px solid var(--fr-line); border-radius: 14px; }
.fr-archive-header { padding-bottom: 20px; margin-bottom: 28px; border-bottom: 1px solid var(--fr-line); }
.fr-archive-header h1 { margin: 0 0 10px; font-size: 28px; line-height: 1.3; letter-spacing: -.02em; font-family: var(--fr-font-serif); }
.fr-archive-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; font-size: 13px; font-variant-numeric: tabular-nums; color: var(--fr-muted); }
.fr-archive-meta a { color: var(--fr-accent); text-decoration: underline; text-underline-offset: 3px; }
.fr-seg { margin: 0 0 22px; break-inside: avoid; }
.fr-source { margin: 0; color: var(--fr-source); font-size: 16px; }
.fr-translation { margin: 8px 0 0; padding: 4px 0 4px 14px; border-left: 2.5px solid var(--fr-accent); color: var(--fr-ink); font-size: 16px; font-weight: 500; }
.fr-seg.fr-role-heading .fr-source, .fr-seg.fr-role-heading .fr-translation { font-family: var(--fr-font-serif); font-weight: 700; font-size: 20px; line-height: 1.35; }
.fr-seg.fr-role-quote { padding: 10px 16px; border-radius: 10px; background: var(--fr-surface); }
@media (min-width: 900px) {
  #fr-mode-bilingual:checked ~ .fr-archive-shell { max-width: 1200px; }
  #fr-mode-bilingual:checked ~ .fr-archive-shell .fr-seg.has-translation { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); column-gap: 36px; align-items: start; }
  #fr-mode-bilingual:checked ~ .fr-archive-shell .fr-seg.has-translation .fr-translation { margin-top: 0; border-left: 0; padding-left: 0; }
}
#fr-mode-source:checked ~ .fr-archive-shell .fr-translation,
#fr-mode-source:checked ~ .fr-archive-shell [data-fluent-read-document-translation="true"],
#fr-mode-source:checked ~ .fr-archive-shell .fluentread-translation { display: none !important; }
#fr-mode-translated:checked ~ .fr-archive-shell .fr-seg.has-translation .fr-source { display: none !important; }
.fr-appendix { margin-top: 44px; padding-top: 28px; border-top: 1px solid var(--fr-line); }
.fr-appendix h2 { margin: 0 0 18px; font-size: 18px; line-height: 1.35; letter-spacing: -.01em; }
.fr-appendix-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 14px; }
.fr-appendix-card { padding: 16px 18px; border: 1px solid var(--fr-line); border-left: 3px solid var(--fr-accent); border-radius: 10px; background: var(--fr-surface); break-inside: avoid; page-break-inside: avoid; }
.fr-appendix-quote { margin: 0; font-size: 15px; line-height: 1.65; font-weight: 600; color: var(--fr-ink); }
.fr-appendix-translation { margin: 8px 0 0; color: var(--fr-source); font-size: 14px; line-height: 1.65; }
.fr-appendix-note { margin: 10px 0 0; padding-top: 10px; border-top: 1px solid var(--fr-line); color: var(--fr-muted); font-size: 13px; line-height: 1.6; }
@media (max-width: 680px) {
  .fr-toolbar { gap: 10px; padding: 10px 14px; }
  .fr-mode-label { padding: 0 9px; font-size: 12px; }
  .fr-archive-shell { margin: 12px; padding: 24px 18px; border-radius: 10px; }
}
@media (max-width: 520px) {
  .fr-brand span { display: none; }
}
@media print {
  @page { margin: 16mm 14mm; }
  body { background: #fff !important; color: #111 !important; font-size: 11pt; line-height: 1.65; }
  .fr-toolbar { display: none !important; }
  .fr-archive-shell { max-width: none !important; margin: 0 !important; padding: 0 !important; border: 0 !important; border-radius: 0 !important; box-shadow: none !important; background: #fff !important; }
  .fr-archive-header { margin-bottom: 18px; padding-bottom: 12px; break-after: avoid; page-break-after: avoid; }
  .fr-archive-meta a { color: #111 !important; text-decoration: none; }
  .fr-seg { margin-bottom: 14px; break-inside: avoid; page-break-inside: avoid; }
  .fr-seg.fr-role-heading { break-after: avoid; page-break-after: avoid; }
  .fr-appendix { margin-top: 24px; padding-top: 16px; }
  .fr-appendix-card { background: #fff !important; border-color: #d2d7e2 !important; }
}
`.trim();
}

function buildArchiveFileName(title: string): string {
    const cleaned = title
        .trim()
        .replace(/\.[^./\\]+$/u, '')
        .replace(/[<>:"/\\|?*\x00-\x1f]+/gu, '-')
        .replace(/\s+/gu, '-')
        .replace(/-+/gu, '-')
        .replace(/^-|-$/gu, '')
        .slice(0, 80);
    return `${cleaned || 'fluentread-snapshot'}-bilingual-archive.html`;
}

function renderSegmentsHtml(segments: readonly ArchiveSegmentRecord[]): string {
    return segments.map((segment) => {
        const hasTranslation = Boolean(segment.translation && hasDistinctTranslation(segment.source, segment.translation));
        const roleClass = segment.role ? ` fr-role-${segment.role}` : '';
        const headingLevel = typeof segment.headingLevel === 'number' && Number.isFinite(segment.headingLevel)
            ? Math.min(6, Math.max(1, Math.trunc(segment.headingLevel)))
            : 2;
        const tag = segment.role === 'heading' ? `h${headingLevel}` : 'p';
        const cfiAttr = segment.cfi ? ` data-epub-cfi="${escapeHtml(segment.cfi)}"` : '';
        const pageAttr = segment.pageNumber !== undefined ? ` data-page-number="${segment.pageNumber}"` : '';
        const sourceHtml = `<${tag} class="fr-source">${escapeMultilineHtml(segment.source)}</${tag}>`;
        const translationHtml = hasTranslation
            ? `<${tag} class="fr-translation fluentread-translation" data-fluent-read-document-translation="true">${escapeMultilineHtml(segment.translation!)}</${tag}>`
            : '';
        return `<section class="fr-seg${roleClass}${hasTranslation ? ' has-translation' : ''}" data-fr-segment-id="${segment.id}"${cfiAttr}${pageAttr}>${sourceHtml}${translationHtml}</section>`;
    }).join('\n');
}

function renderAppendixHtml(highlights: readonly ArchiveHighlightItem[], appendixTitle: string): string {
    if (highlights.length === 0) return '';
    const cards = highlights.map((item) => {
        const translation = item.translation ? `<p class="fr-appendix-translation">${escapeMultilineHtml(item.translation)}</p>` : '';
        const note = item.note ? `<p class="fr-appendix-note">${escapeMultilineHtml(item.note)}</p>` : '';
        return `<li class="fr-appendix-card" data-fr-highlight-kind="${escapeHtml(item.kind)}"><p class="fr-appendix-quote">${escapeMultilineHtml(item.quote)}</p>${translation}${note}</li>`;
    }).join('\n');
    return `<section class="fr-appendix" aria-label="${escapeHtml(appendixTitle)}"><h2>${escapeHtml(appendixTitle)}</h2><ul class="fr-appendix-list">${cards}</ul></section>`;
}

function renderArchivePrefixHtml(options: {
    readonly targetLanguage: string;
    readonly title: string;
    readonly css: string;
    readonly defaultView: ArchiveViewMode;
    readonly labels: BilingualArchiveLabels;
    readonly capturedAt: string;
    readonly safeSourceUrl?: string;
    readonly bodyContent: string;
    readonly appendixHtml: string;
}): string {
    const {targetLanguage, title, css, defaultView, labels, capturedAt, safeSourceUrl, bodyContent, appendixHtml} = options;
    const sourceLinkHtml = safeSourceUrl
        ? `<a href="${escapeHtml(safeSourceUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(labels.sourceLink)}</a>`
        : '';
    return [
        '<!doctype html>',
        `<html lang="${escapeHtml(targetLanguage || 'zh-CN')}">`,
        '<head>',
        '<meta charset="utf-8">',
        `<meta http-equiv="Content-Security-Policy" content="${ARCHIVE_CSP}">`,
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        `<title>${escapeHtml(title)}</title>`,
        `<style>${css}</style>`,
        '</head>',
        '<body>',
        `<input class="fr-view-radio" type="radio" name="fr-archive-view" id="fr-mode-bilingual"${defaultView === 'bilingual' ? ' checked' : ''}>`,
        `<input class="fr-view-radio" type="radio" name="fr-archive-view" id="fr-mode-source"${defaultView === 'source' ? ' checked' : ''}>`,
        `<input class="fr-view-radio" type="radio" name="fr-archive-view" id="fr-mode-translated"${defaultView === 'translated' ? ' checked' : ''}>`,
        '<header class="fr-toolbar">',
        `<div class="fr-brand"><strong>FluentRead</strong><span title="${escapeHtml(title)}">${escapeHtml(title)}</span></div>`,
        '<div class="fr-mode-switch" role="radiogroup">',
        `<label class="fr-mode-label" for="fr-mode-bilingual">${escapeHtml(labels.bilingual)}</label>`,
        `<label class="fr-mode-label" for="fr-mode-source">${escapeHtml(labels.source)}</label>`,
        `<label class="fr-mode-label" for="fr-mode-translated">${escapeHtml(labels.translated)}</label>`,
        '</div>',
        '</header>',
        '<main class="fr-archive-shell">',
        '<div class="fr-archive-header">',
        `<h1>${escapeHtml(title)}</h1>`,
        `<div class="fr-archive-meta"><span>${escapeHtml(capturedAt)}</span>${sourceLinkHtml}</div>`,
        '</div>',
        `<article class="fr-archive-body">${bodyContent}</article>`,
        appendixHtml,
        '</main>',
        `<script type="${BILINGUAL_ARCHIVE_MANIFEST_MIME}" id="${BILINGUAL_ARCHIVE_MANIFEST_ID}">`,
    ].join('\n');
}

function buildBilingualArchiveInternal(input: BuildBilingualArchiveInput, includeHtml: boolean): BuildBilingualArchiveResult {
    const defaultView: ArchiveViewMode = input.defaultView ?? 'bilingual';
    const capturedAt = input.capturedAt ?? new Date().toISOString();
    const safeSourceUrl = sanitizeArchiveSourceUrl(input.sourceUrl);
    const highlights = input.highlights ?? [];
    const includeAppendix = input.includeAppendix ?? highlights.length > 0;
    const skippedAssetList = input.skippedAssets ?? [];
    const labels: BilingualArchiveLabels = {...DEFAULT_ARCHIVE_LABELS, ...input.labels};
    const title = input.title.trim() || 'FluentRead Bilingual Archive';
    const bodyContent = input.bodyHtml !== undefined
        ? stripActiveArchiveHtml(input.bodyHtml)
        : renderSegmentsHtml(input.segments);
    const appendixHtml = includeAppendix ? renderAppendixHtml(highlights, labels.appendixTitle) : '';
    const css = buildZeroScriptArchiveCss();

    const baseManifest: BilingualArchiveManifestV1 = {
        schemaVersion: BILINGUAL_ARCHIVE_MANIFEST_VERSION,
        generator: 'FluentRead',
        generatorVersion: input.generatorVersion,
        capturedAt,
        ...(safeSourceUrl !== undefined ? {sourceUrl: safeSourceUrl} : {}),
        title,
        sourceKind: input.sourceKind,
        sourceLanguage: input.sourceLanguage,
        targetLanguage: input.targetLanguage,
        defaultView,
        includeAppendix,
        segments: input.segments,
        highlights,
        personalCorrectionCount: Math.max(0, Math.floor(input.personalCorrectionCount ?? 0)),
        skippedAssetList,
        stats: {
            inlinedAssets: Math.max(0, Math.floor(input.inlinedAssets ?? 0)),
            skippedAssets: skippedAssetList.length,
            totalBytes: 0,
            truncated: input.truncated === true,
        },
    };

    const prefixHtml = renderArchivePrefixHtml({
        targetLanguage: input.targetLanguage,
        title,
        css,
        defaultView,
        labels,
        capturedAt,
        safeSourceUrl,
        bodyContent,
        appendixHtml,
    });
    // 单遍序列化清单与单遍原生 UTF-8 编码，避免大归档二次渲染与编码。
    const draftManifestJson = serializeArchiveManifestJson(baseManifest);
    const {html, bytes, totalBytes} = assembleArchiveOutput(prefixHtml, draftManifestJson, includeHtml);

    return {
        html,
        bytes,
        manifest: {
            ...baseManifest,
            stats: {
                ...baseManifest.stats,
                totalBytes,
            },
        },
        fileName: buildArchiveFileName(title),
    };
}

/**
 * 构建自包含、零脚本、纯 CSS 三态切换的双语单文件 HTML 归档快照，
 * 并内嵌经严格 `<`/`>`/`\u2028`/`\u2029` 转义的 `application/vnd.fluentread.archive+json` 清单。
 */
export function buildBilingualArchiveHtml(input: BuildBilingualArchiveInput): BuildBilingualArchiveResult {
    return buildBilingualArchiveInternal(input, true);
}

/** 仅生成归档 UTF-8 字节与清单，跳过未使用的完整 HTML 字符串拼接以降低大文档内存峰值。 */
export function buildBilingualArchiveBytes(input: BuildBilingualArchiveInput): Omit<BuildBilingualArchiveResult, 'html'> {
    const {html: _unused, ...result} = buildBilingualArchiveInternal(input, false);
    return result;
}

const MANIFEST_TAG_RE = /<script\b[^>]*type=["']application\/vnd\.fluentread\.archive\+json["'][^>]*>([\s\S]*?)<\/script>/iu;

/** 从 FluentRead 双语单文件 HTML 归档中无损解析清单、段落原文、译文与批注记录。 */
export function parseBilingualArchiveHtml(html: string): ParsedBilingualArchive | null {
    if (typeof html !== 'string' || !html.includes(BILINGUAL_ARCHIVE_MANIFEST_MIME)) return null;
    const match = MANIFEST_TAG_RE.exec(html);
    if (!match) return null;
    const manifest = parseArchiveManifestJson(match[1]!);
    if (!manifest) return null;
    const translations = manifest.segments.map(segment => segment.translation ?? '');
    return {
        manifest,
        segments: manifest.segments,
        translations,
        highlights: manifest.highlights,
    };
}
