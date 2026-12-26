/**
 * @file src/features/document-translation/services/epubBinary.ts
 * 文件职责：负责 ePub 电子书压缩包的受限解析、章节与 OPF 清单读取、XHTML 双语导出、目录标题本地化及 mimetype 首项无压缩归档。
 * 主要内容：校验 ePub 签名与 META-INF 容器结构，按 spine 顺序提取章节文本片段；导出时保持 EPUB2/XHTML 格式兼容、同步更新 NCX/NAV 目录并保留未修改资源的原始压缩方式。
 * 模块边界：仅承担 ePub 二进制压缩包的读写编排，HTML 分段与目录规则分别委托 core/document 与 core/epubNavigation。
 */
import {hasDistinctTranslation} from '@/src/core/translation/result';
import type JSZip from 'jszip';
import {
    assertArchiveSafetyFromBytes,
    generateDocumentArchive,
    openArchiveReader,
    preserveStoredDocumentEntries,
    readArchiveEntryTextFromBytes,
    spliceDocumentArchiveAsync,
    type SpliceArchiveEntry,
} from './archive';
import type {EpubNavigationEntry, EpubNavigationKind, EpubNavigationTarget} from '../core/epubNavigation';
import {
    getDocumentFormatLabel,
    parseDocument,
    renderDocument,
    type DocumentRenderMode,
    type DocumentSegment,
    type EpubDocumentChapter,
    type ParsedDocument,
} from '@/src/features/document-translation/core/document';
import {renderHtmlTranslation} from '../core/formats/html';
import {
    assertArchiveSafety,
    awaitDocumentRead,
    createTimeSlicer,
    parseXmlAttributes,
    readArchiveText,
    resolveZipPath,
    xmlDecode,
    type CreateDocumentDownloadOptions,
} from './binaryShared';

const epubParsedChapterCache = new WeakMap<EpubDocumentChapter, ParsedDocument>();
const HTML_HEADING_TAG_PATTERN = /<h[1-6](?=[\s>/])/iu;
const HTML_HEADING_TOKEN_PATTERN = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<(script|style)\b[\s\S]*?<\/\1\s*>|<(\/?)h([1-6])(?=[\s>/])(?:[^"'<>]|"[^"]*"|'[^']*')*>/giu;

/** 仅从已解析章节 parts 中拼出译文态的 h1-h6 片段供目录匹配，避免双语导出整章二次调用 renderDocument。 */
function renderLocalizedHeadingsOnly(parsedChapter: ParsedDocument, translations: readonly string[]): string {
    const out: string[] = [];
    let inHeading = false;
    for (const part of parsedChapter.parts) {
        if (part.kind === 'segment') {
            if (inHeading) {
                const translation = translations[part.segmentIndex];
                const body = hasDistinctTranslation(part.source, translation)
                    ? renderHtmlTranslation(part, translation!)
                    : (part.rawSource ?? part.source);
                out.push(`${part.prefix}${body}${part.suffix}`);
            }
            continue;
        }
        const literal = part.value;
        if (!inHeading && !HTML_HEADING_TAG_PATTERN.test(literal)) continue;
        HTML_HEADING_TOKEN_PATTERN.lastIndex = 0;
        let cursor = 0;
        let match = HTML_HEADING_TOKEN_PATTERN.exec(literal);
        while (match) {
            if (inHeading && match.index > cursor) out.push(literal.slice(cursor, match.index));
            const token = match[0];
            if (match[3]) {
                if (match[2] === '/' && inHeading) {
                    out.push(token);
                    inHeading = false;
                } else {
                    if (!/\/>\s*$/u.test(token)) inHeading = true;
                    out.push(token);
                }
            } else if (inHeading) {
                out.push(token);
            }
            cursor = match.index + token.length;
            match = HTML_HEADING_TOKEN_PATTERN.exec(literal);
        }
        if (inHeading && cursor < literal.length) out.push(literal.slice(cursor));
    }
    return `<html xmlns="http://www.w3.org/1999/xhtml">${out.join('')}</html>`;
}

export function chapterTitle(source: string, fallback: string): string {
    const rawTitle = source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/iu)?.[1];
    if (!rawTitle) return fallback;
    const title = xmlDecode(rawTitle.replace(/<[^>]+>/gu, '')).replace(/\s+/gu, ' ').trim();
    return title || fallback;
}

interface EpubManifestItem {
    path: string;
    mediaType: string;
    properties: string[];
}

async function readEpubPackageFromReader(
    readText: (path: string) => Promise<string | null>,
): Promise<{opfXml: string; manifest: Map<string, EpubManifestItem>} | undefined> {
    const containerXml = await readText('META-INF/container.xml');
    if (containerXml === null) return undefined;
    const rootfileMatch = containerXml.match(/<rootfile\b([^>]*)\/?\s*>/iu);
    const opfPath = rootfileMatch ? parseXmlAttributes(rootfileMatch[1])['full-path'] : '';
    if (!opfPath) return undefined;
    const opfXml = await readText(opfPath);
    if (opfXml === null) return undefined;

    const manifest = new Map<string, EpubManifestItem>();
    for (const [, item] of opfXml.matchAll(/<item\b([^>]*)\/?\s*>/giu)) {
        const attributes = parseXmlAttributes(item);
        if (attributes.id && attributes.href) {
            manifest.set(attributes.id, {
                path: resolveZipPath(opfPath, attributes.href),
                mediaType: attributes['media-type'] || '',
                properties: (attributes.properties || '').split(/\s+/u),
            });
        }
    }
    return {opfXml, manifest};
}

export async function parseEpub(fileName: string, bytes: Uint8Array, signal?: AbortSignal): Promise<ParsedDocument> {
    const reader = await openArchiveReader(bytes, 'ePub', signal);
    if (!reader.has('mimetype') || !reader.has('META-INF/container.xml')) {
        throw new Error('ePub 文件结构无效：缺少 mimetype 或 META-INF/container.xml');
    }
    const mimetype = (await reader.readText('mimetype', signal))!.trim();
    if (mimetype !== 'application/epub+zip') {
        throw new Error('ePub 文件签名无效，文件可能已损坏或扩展名不正确');
    }

    const epub = await readEpubPackageFromReader(path => reader.readText(path, signal));
    if (!epub) throw new Error('ePub 文件结构无效：找不到内容清单 OPF');
    const {opfXml, manifest} = epub;

    const orderedChapters: Array<{path: string; mediaType: string}> = [];
    const itemrefPattern = /<itemref\b([^>]*)\/?\s*>/giu;
    let itemrefMatch = itemrefPattern.exec(opfXml);
    while (itemrefMatch) {
        const idref = parseXmlAttributes(itemrefMatch[1]).idref;
        const entry = idref ? manifest.get(idref) : undefined;
        if (entry && /^(?:application\/xhtml\+xml|text\/html)$/iu.test(entry.mediaType)) orderedChapters.push(entry);
        itemrefMatch = itemrefPattern.exec(opfXml);
    }
    if (orderedChapters.length === 0) {
        manifest.forEach((entry) => {
            if (/^(?:application\/xhtml\+xml|text\/html)$/iu.test(entry.mediaType)) orderedChapters.push(entry);
        });
    }

    const segments: DocumentSegment[] = [];
    const chapters: EpubDocumentChapter[] = [];
    const yieldIfNeeded = createTimeSlicer();
    for (const [chapterIndex, {path, mediaType}] of orderedChapters.entries()) {
        signal?.throwIfAborted();
        const source = await reader.readText(path, signal);
        if (source === null) continue;
        const parsed = parseDocument('chapter.html', source);
        if (parsed.segments.length === 0) continue;
        const title = chapterTitle(source, `第 ${chapterIndex + 1} 章`);
        const segmentOffset = segments.length;
        parsed.segments.forEach((segment, segmentIndex) => {
            segments.push({
                id: segments.length,
                source: segment.source,
                contextLabel: segmentIndex === 0 ? title : undefined,
            });
        });
        const chapter: EpubDocumentChapter = {path, source, segmentOffset, segmentCount: parsed.segments.length, title, mediaType};
        epubParsedChapterCache.set(chapter, parsed);
        chapters.push(chapter);
        await yieldIfNeeded();
    }

    if (segments.length === 0) throw new Error('ePub 中没有找到可翻译的章节文字');
    return {
        fileName,
        format: 'epub',
        label: getDocumentFormatLabel('epub'),
        parts: [],
        segments,
        binary: {kind: 'epub', bytes, chapters},
    };
}

export async function renderEpub(
    document: ParsedDocument,
    translations: readonly string[],
    mode: DocumentRenderMode,
    options: CreateDocumentDownloadOptions,
): Promise<Uint8Array> {
    if (document.binary?.kind !== 'epub') throw new Error('ePub 文档状态无效，请重新打开文件');
    const sourceBytes = document.binary.bytes;
    options.signal?.throwIfAborted();
    const canSplice = assertArchiveSafetyFromBytes(sourceBytes, 'ePub');
    let zip: JSZip | undefined;
    const ensureZip = async (): Promise<JSZip> => {
        if (!zip) {
            const {default: JSZip} = await import('jszip');
            options.signal?.throwIfAborted();
            zip = await awaitDocumentRead(JSZip.loadAsync(sourceBytes), options.signal);
            options.signal?.throwIfAborted();
            assertArchiveSafety(zip, 'ePub', sourceBytes.byteLength);
        }
        return zip;
    };
    const readText = async (path: string): Promise<string | null> => {
        if (canSplice && !zip) {
            return readArchiveEntryTextFromBytes(sourceBytes, path, options.signal);
        }
        const loaded = await ensureZip();
        const entry = loaded.file(path);
        return entry ? readArchiveText(entry, options.signal) : null;
    };

    const {readEpubHeadingTranslations, readEpubNavigation, renderEpubNavigation, resolveEpubNavigationTarget} = await import('../core/epubNavigation');
    const epub = await readEpubPackageFromReader(readText);
    const packageTag = epub?.opfXml.match(/<package\b([^>]*)>/iu);
    const epub2 = packageTag && parseXmlAttributes(packageTag[1]).version === '2.0';
    const navigation = new Map<string, {
        source: string;
        kind: EpubNavigationKind;
        links: EpubNavigationEntry[];
        targets: Array<EpubNavigationTarget | undefined>;
        rendered?: string;
    }>();
    if (epub) {
        const {opfXml, manifest} = epub;
        const navFiles = [...manifest.values()]
            .filter(item => item.mediaType === 'application/xhtml+xml' && item.properties.includes('nav'))
            .map(item => ({path: item.path, kind: 'xhtml' as const}));
        const spine = opfXml.match(/<spine\b([^>]*)>/iu);
        const ncx = spine ? manifest.get(parseXmlAttributes(spine[1]).toc) : undefined;
        for (const {path, kind} of [
            ...navFiles,
            ...(ncx?.mediaType === 'application/x-dtbncx+xml' ? [{path: ncx.path, kind: 'ncx' as const}] : []),
        ]) {
            const source = await readText(path);
            if (source === null) continue;
            const links = readEpubNavigation(source, kind);
            if (links?.length) navigation.set(path, {source, kind, links, targets: links.map(link => resolveEpubNavigationTarget(path, link.href))});
        }
    }
    const destinations = new Set([...navigation.values()].flatMap(file => file.targets.map(target => target?.path)));
    const headings = new Map<string, Map<string, string>>();
    const replacements = new Map<string, SpliceArchiveEntry>();
    const yieldIfNeeded = createTimeSlicer();
    for (const chapter of document.binary.chapters) {
        await yieldIfNeeded();
        options.signal?.throwIfAborted();
        const parsedChapter = epubParsedChapterCache.get(chapter) ?? parseDocument('chapter.html', chapter.source);
        const chapterTranslations = translations.slice(chapter.segmentOffset, chapter.segmentOffset + chapter.segmentCount);
        // XHTML chapters must remain XML; do not rewrite literal source/script text while fixing generated line breaks.
        const xhtml = chapter.mediaType === 'application/xhtml+xml' || !chapter.mediaType && /xmlns\s*=\s*["']http:\/\/www\.w3\.org\/1999\/xhtml["']/iu.test(chapter.source);
        const renderOptions = {xhtml: xhtml && epub2 ? 'epub2' as const : xhtml};
        const rendered = renderDocument(parsedChapter, chapterTranslations, mode, Infinity, renderOptions);
        const nav = navigation.get(chapter.path);
        if (nav) nav.rendered = rendered;
        headings.delete(chapter.path);
        if (
            destinations.has(chapter.path)
            && HTML_HEADING_TAG_PATTERN.test(chapter.source)
            && parsedChapter.segments.some(({id, source}) => hasDistinctTranslation(source, chapterTranslations[id]))
        ) {
            const localized = mode === 'translated' ? rendered : renderLocalizedHeadingsOnly(parsedChapter, chapterTranslations);
            headings.set(chapter.path, readEpubHeadingTranslations(chapter.source, localized));
        }
        replacements.set(chapter.path, {data: rendered, compression: 'DEFLATE'});
    }
    for (const [path, {source, kind, links, targets, rendered = source}] of navigation) {
        options.signal?.throwIfAborted();
        const labels = targets.map(target => target && headings.get(target.path)?.get(target.fragment));
        const updated = renderEpubNavigation(source, links, rendered, kind, mode, labels);
        if (updated !== rendered) {
            replacements.set(path, {data: updated, compression: 'DEFLATE'});
        }
    }
    replacements.set('mimetype', {data: 'application/epub+zip', compression: 'STORE'});
    if (canSplice) {
        const spliced = await spliceDocumentArchiveAsync(sourceBytes, replacements, {
            mimeType: 'application/epub+zip',
            compressionLevel: 3,
            firstEntryName: 'mimetype',
        }, {signal: options.signal, onProgress: options.onArchiveProgress});
        if (spliced) return spliced;
    }

    const loadedZip = await ensureZip();
    const changedPaths = new Set(replacements.keys());
    for (const [path, entry] of replacements) {
        loadedZip.file(path, entry.data, entry.compression === 'STORE' ? {compression: 'STORE'} : undefined);
    }
    preserveStoredDocumentEntries(loadedZip, sourceBytes, changedPaths);
    // 更新文件不会改变 JSZip 的键顺序；EPUB 要求 mimetype 是第一条本地记录。
    const {mimetype, ...resources} = loadedZip.files;
    // 整数形资源名也会被普通对象枚举提前；显式枚举顺序保证 mimetype 始终第一。
    loadedZip.files = new Proxy({mimetype, ...resources}, {ownKeys: files => ['mimetype', ...Reflect.ownKeys(files).filter(path => path !== 'mimetype')]});
    return generateDocumentArchive(loadedZip, {
        mimeType: 'application/epub+zip',
        compression: 'DEFLATE',
        compressionOptions: {level: 3},
    }, {signal: options.signal, onProgress: options.onArchiveProgress});
}
