/**
 * @file src/features/document-translation/core/legacyPpt.ts
 * 文件职责：实现旧版 PowerPoint 97–2003 `.ppt`（MS-PPT 二进制）的纯 TypeScript 解析器，提取有序幻灯片、标题角色与演讲者备注并合成 PresentationML 部件。
 * 主要内容：支持加密检测（`EncryptedSummary` 与 `CryptSession10Container`），沿 `Current User` → `UserEditAtom` 链构建最新 `PersistDirectory` 增量持久化映射，联合读取 `SlideListWithText` 与 `SlideContainer`/`NotesContainer` 形状文本框中的 UTF-16LE/CP1252 文字，并具备无 `Current User` 时的直接遍历回退。
 * 模块边界：无浏览器或 ZIP I/O 副作用的纯解析算法，复用 officeTextFilter 的可译文字过滤与 ooxmlSynthesize 的幻灯片 XML 合成。
 */
import type {DocumentSegment, PptxDocumentPart} from './formats/shared';
import {
    createDrmOfficeError,
    createEncryptedOfficeError,
    detectOle2Protection,
    LegacyOfficeError,
    type CfbArchive,
} from './ole2Cfb';
import {
    synthesizePptxPartXml,
    type LegacyPptXmlParagraph,
} from './ooxmlSynthesize';
import {isTranslatablePptxText} from './officeTextFilter';

export interface LegacyPptSlideDraft {
    slideNumber: number;
    paragraphs: Array<{text: string; role: 'heading' | 'paragraph'}>;
    notes: string[];
}

export interface LegacyPptBuildResult {
    segments: DocumentSegment[];
    parts: PptxDocumentPart[];
}

const RT_DOCUMENT = 0x03e8;
const RT_SLIDE = 0x03ee;
const RT_SLIDE_ATOM = 0x03ef;
const RT_NOTES = 0x03f0;
const RT_SLIDE_PERSIST_ATOM = 0x03f3;
const RT_TEXT_HEADER_ATOM = 0x0f9f;
const RT_TEXT_CHARS_ATOM = 0x0fa0;
const RT_TEXT_BYTES_ATOM = 0x0fa8;
const RT_SLIDE_LIST_WITH_TEXT = 0x0ff0;
const RT_USER_EDIT_ATOM = 0x0ff5;
const RT_CURRENT_USER_ATOM = 0x0ff6;
const RT_PERSIST_DIRECTORY_ATOM = 0x1772;
const RT_CRYPT_SESSION_10_CONTAINER = 0x2f14;

interface PptRecordHeader {
    ver: number;
    instance: number;
    type: number;
    length: number;
    payloadStart: number;
    end: number;
}

function readRecordHeader(view: DataView, offset: number, limit: number): PptRecordHeader | undefined {
    if (offset < 0 || offset + 8 > limit) return undefined;
    const verInst = view.getUint16(offset, true);
    const type = view.getUint16(offset + 2, true);
    const length = view.getUint32(offset + 4, true);
    const payloadStart = offset + 8;
    const end = Math.min(limit, payloadStart + length);
    return {
        ver: verInst & 0x0f,
        instance: verInst >>> 4,
        type,
        length,
        payloadStart,
        end,
    };
}

const UTF16LE_DECODER = new TextDecoder('utf-16le');
const CP1252_DECODER = new TextDecoder('windows-1252');

function decodePptText(bytes: Uint8Array, header: PptRecordHeader): string {
    const slice = bytes.subarray(header.payloadStart, header.end);
    if (header.type === RT_TEXT_CHARS_ATOM) {
        return UTF16LE_DECODER.decode(slice);
    }
    return CP1252_DECODER.decode(slice);
}

function splitPptParagraphs(raw: string): string[] {
    const results: string[] = [];
    for (const part of raw.split(/\r\n?|\n/u)) {
        const cleaned = part
            .replace(/\u000b/gu, '\n')
            .replace(/[\u0000-\u0008\u000e-\u001f\u007f]/gu, '')
            .trim();
        if (cleaned && isTranslatablePptxText(cleaned)) {
            results.push(cleaned);
        }
    }
    return results;
}

function isHeadingTextType(textType: number | undefined): boolean {
    return textType === 0 || textType === 6;
}

function parsePersistDirectory(
    bytes: Uint8Array,
    view: DataView,
    offset: number,
    target: Map<number, number>,
): void {
    const header = readRecordHeader(view, offset, bytes.byteLength);
    if (!header || header.type !== RT_PERSIST_DIRECTORY_ATOM) return;
    let pos = header.payloadStart;
    while (pos + 4 <= header.end) {
        const entry = view.getUint32(pos, true);
        pos += 4;
        const baseId = entry & 0x000fffff;
        const count = entry >>> 20;
        for (let index = 0; index < count && pos + 4 <= header.end; index += 1) {
            target.set(baseId + index, view.getUint32(pos, true));
            pos += 4;
        }
    }
}

function buildPersistState(
    pptBytes: Uint8Array,
    pptView: DataView,
    currentUserBytes: Uint8Array | undefined,
): {persistMap: Map<number, number>; docPersistId?: number} {
    const persistMap = new Map<number, number>();
    if (!currentUserBytes || currentUserBytes.byteLength < 20) {
        return {persistMap};
    }
    const cuView = new DataView(currentUserBytes.buffer, currentUserBytes.byteOffset, currentUserBytes.byteLength);
    const cuHeader = readRecordHeader(cuView, 0, currentUserBytes.byteLength);
    if (!cuHeader || cuHeader.type !== RT_CURRENT_USER_ATOM || cuHeader.end - cuHeader.payloadStart < 12) {
        return {persistMap};
    }
    const firstEditOffset = cuView.getUint32(cuHeader.payloadStart + 8, true);
    const edits: Array<{persistDirOffset: number; docPersistId: number}> = [];
    const visited = new Set<number>();
    let editOffset = firstEditOffset;

    while (editOffset > 0 && editOffset < pptBytes.byteLength && !visited.has(editOffset)) {
        visited.add(editOffset);
        const editHeader = readRecordHeader(pptView, editOffset, pptBytes.byteLength);
        if (!editHeader || editHeader.type !== RT_USER_EDIT_ATOM || editHeader.end - editHeader.payloadStart < 20) break;
        const lastEditOffset = pptView.getUint32(editHeader.payloadStart + 8, true);
        const persistDirOffset = pptView.getUint32(editHeader.payloadStart + 12, true);
        const docPersistId = pptView.getUint32(editHeader.payloadStart + 16, true);
        edits.push({persistDirOffset, docPersistId});
        editOffset = lastEditOffset;
    }

    // 从最早编辑回放至最新编辑，保证增量保存的较新记录覆盖旧位置。
    for (let index = edits.length - 1; index >= 0; index -= 1) {
        parsePersistDirectory(pptBytes, pptView, edits[index].persistDirOffset, persistMap);
    }
    return {persistMap, docPersistId: edits[0]?.docPersistId};
}

function extractTextsFromContainer(
    bytes: Uint8Array,
    view: DataView,
    start: number,
    end: number,
    out: Array<{text: string; role: 'heading' | 'paragraph'}>,
    depth = 0,
): {notesIdRef?: number} {
    if (depth > 32) return {};
    let pos = start;
    let currentTextType: number | undefined;
    let notesIdRef: number | undefined;

    while (pos + 8 <= end) {
        const header = readRecordHeader(view, pos, end)!;
        if (header.type === RT_CRYPT_SESSION_10_CONTAINER) {
            throw createEncryptedOfficeError();
        }
        if (header.type === RT_SLIDE_ATOM && header.end - header.payloadStart >= 20) {
            const candidate = view.getUint32(header.payloadStart + 16, true);
            if (candidate > 0) notesIdRef = candidate;
        } else if (header.type === RT_TEXT_HEADER_ATOM && header.end - header.payloadStart >= 4) {
            currentTextType = view.getUint32(header.payloadStart, true);
        } else if (header.type === RT_TEXT_CHARS_ATOM || header.type === RT_TEXT_BYTES_ATOM) {
            const role: 'heading' | 'paragraph' = isHeadingTextType(currentTextType) ? 'heading' : 'paragraph';
            for (const text of splitPptParagraphs(decodePptText(bytes, header))) {
                out.push({text, role});
            }
            currentTextType = undefined;
        } else if (header.ver === 0x0f && header.end > header.payloadStart) {
            extractTextsFromContainer(bytes, view, header.payloadStart, header.end, out, depth + 1);
        }
        pos = header.end;
    }
    return {notesIdRef};
}

interface SlwtEntry {
    persistIdRef: number;
    slideId: number;
    texts: Array<{text: string; role: 'heading' | 'paragraph'}>;
}

function parseSlideListWithText(bytes: Uint8Array, view: DataView, start: number, end: number): SlwtEntry[] {
    const entries: SlwtEntry[] = [];
    let current: SlwtEntry | undefined;
    let currentTextType: number | undefined;
    let pos = start;

    while (pos + 8 <= end) {
        const header = readRecordHeader(view, pos, end)!;
        if (header.type === RT_SLIDE_PERSIST_ATOM && header.end - header.payloadStart >= 16) {
            const persistIdRef = view.getUint32(header.payloadStart, true);
            const slideId = view.getUint32(header.payloadStart + 12, true);
            current = {persistIdRef, slideId, texts: []};
            entries.push(current);
            currentTextType = undefined;
        } else if (current && header.type === RT_TEXT_HEADER_ATOM && header.end - header.payloadStart >= 4) {
            currentTextType = view.getUint32(header.payloadStart, true);
        } else if (current && (header.type === RT_TEXT_CHARS_ATOM || header.type === RT_TEXT_BYTES_ATOM)) {
            const role: 'heading' | 'paragraph' = isHeadingTextType(currentTextType) ? 'heading' : 'paragraph';
            for (const text of splitPptParagraphs(decodePptText(bytes, header))) {
                current.texts.push({text, role});
            }
            currentTextType = undefined;
        }
        pos = header.end;
    }
    return entries;
}

function findTopLevelRecords(bytes: Uint8Array, view: DataView, recordType: number): PptRecordHeader[] {
    const found: PptRecordHeader[] = [];
    let pos = 0;
    while (pos + 8 <= bytes.byteLength) {
        const header = readRecordHeader(view, pos, bytes.byteLength)!;
        if (header.type === RT_CRYPT_SESSION_10_CONTAINER) throw createEncryptedOfficeError();
        if (header.type === recordType) found.push(header);
        pos = header.end;
    }
    return found;
}

export function extractLegacyPptSlidesFromCfb(archive: CfbArchive): LegacyPptSlideDraft[] {
    const protection = detectOle2Protection(archive);
    if (protection === 'drm') throw createDrmOfficeError();
    if (protection === 'encrypted') throw createEncryptedOfficeError();

    const pptBytes = archive.getStream('PowerPoint Document');
    if (!pptBytes || pptBytes.byteLength < 8) {
        throw new LegacyOfficeError('corrupted', 'PPT 文件缺少有效的 PowerPoint Document 流');
    }
    const pptView = new DataView(pptBytes.buffer, pptBytes.byteOffset, pptBytes.byteLength);
    const {persistMap, docPersistId} = buildPersistState(pptBytes, pptView, archive.getStream('Current User'));

    let docHeader: PptRecordHeader | undefined;
    if (docPersistId !== undefined) {
        const docOffset = persistMap.get(docPersistId);
        if (docOffset !== undefined) {
            const candidate = readRecordHeader(pptView, docOffset, pptBytes.byteLength);
            if (candidate?.type === RT_DOCUMENT) docHeader = candidate;
        }
    }
    if (!docHeader) {
        docHeader = findTopLevelRecords(pptBytes, pptView, RT_DOCUMENT).at(-1);
    }

    const slideEntries: SlwtEntry[] = [];
    const notesBySlideId = new Map<number, SlwtEntry>();
    if (docHeader) {
        let pos = docHeader.payloadStart;
        while (pos + 8 <= docHeader.end) {
            const header = readRecordHeader(pptView, pos, docHeader.end)!;
            if (header.type === RT_CRYPT_SESSION_10_CONTAINER) throw createEncryptedOfficeError();
            if (header.type === RT_SLIDE_LIST_WITH_TEXT) {
                if (header.instance === 0) {
                    slideEntries.push(...parseSlideListWithText(pptBytes, pptView, header.payloadStart, header.end));
                } else if (header.instance === 2) {
                    for (const note of parseSlideListWithText(pptBytes, pptView, header.payloadStart, header.end)) {
                        notesBySlideId.set(note.slideId, note);
                    }
                }
            }
            pos = header.end;
        }
    }

    const slides: LegacyPptSlideDraft[] = [];
    if (slideEntries.length > 0) {
        slideEntries.forEach((entry, index) => {
            const paragraphs = [...entry.texts];
            const seenTexts = new Set(paragraphs.map((item) => item.text));
            let notesIdRef: number | undefined;

            const slideOffset = persistMap.get(entry.persistIdRef);
            if (slideOffset !== undefined) {
                const slideHeader = readRecordHeader(pptView, slideOffset, pptBytes.byteLength);
                if (slideHeader?.type === RT_SLIDE) {
                    const containerTexts: Array<{text: string; role: 'heading' | 'paragraph'}> = [];
                    const meta = extractTextsFromContainer(pptBytes, pptView, slideHeader.payloadStart, slideHeader.end, containerTexts);
                    notesIdRef = meta.notesIdRef;
                    for (const item of containerTexts) {
                        if (!seenTexts.has(item.text)) {
                            seenTexts.add(item.text);
                            paragraphs.push(item);
                        }
                    }
                }
            }

            const notes: string[] = [];
            const seenNotes = new Set<string>();
            const noteEntry = notesIdRef !== undefined ? notesBySlideId.get(notesIdRef) : undefined;
            if (noteEntry) {
                for (const item of noteEntry.texts) {
                    if (!seenNotes.has(item.text)) {
                        seenNotes.add(item.text);
                        notes.push(item.text);
                    }
                }
                const noteOffset = persistMap.get(noteEntry.persistIdRef);
                if (noteOffset !== undefined) {
                    const noteHeader = readRecordHeader(pptView, noteOffset, pptBytes.byteLength);
                    if (noteHeader?.type === RT_NOTES) {
                        const containerNotes: Array<{text: string; role: 'heading' | 'paragraph'}> = [];
                        extractTextsFromContainer(pptBytes, pptView, noteHeader.payloadStart, noteHeader.end, containerNotes);
                        for (const item of containerNotes) {
                            if (!seenNotes.has(item.text)) {
                                seenNotes.add(item.text);
                                notes.push(item.text);
                            }
                        }
                    }
                }
            }

            if (paragraphs.length > 0 || notes.length > 0) {
                slides.push({slideNumber: index + 1, paragraphs, notes});
            }
        });
        return slides;
    }

    // 无 DocumentContainer/SLWT 时，退回扫描顶层 SlideContainer。
    const directSlides = findTopLevelRecords(pptBytes, pptView, RT_SLIDE);
    directSlides.forEach((slideHeader, index) => {
        const paragraphs: Array<{text: string; role: 'heading' | 'paragraph'}> = [];
        extractTextsFromContainer(pptBytes, pptView, slideHeader.payloadStart, slideHeader.end, paragraphs);
        if (paragraphs.length > 0) {
            slides.push({slideNumber: index + 1, paragraphs, notes: []});
        }
    });
    return slides;
}

export function buildLegacyPptParts(slides: readonly LegacyPptSlideDraft[]): LegacyPptBuildResult {
    const segments: DocumentSegment[] = [];
    const parts: PptxDocumentPart[] = [];

    for (const slide of slides) {
        if (slide.paragraphs.length > 0) {
            const label = `Slide ${slide.slideNumber}`;
            const xmlParagraphs: LegacyPptXmlParagraph[] = slide.paragraphs.map((item, idx) => {
                const segmentIndex = segments.length;
                segments.push({
                    id: segmentIndex,
                    source: item.text,
                    contextLabel: idx === 0 ? label : undefined,
                    pathLabel: label,
                    role: item.role,
                });
                return {text: item.text, role: item.role, segmentIndex};
            });
            const synthesized = synthesizePptxPartXml('slide', xmlParagraphs);
            parts.push({
                path: `ppt/slides/slide${slide.slideNumber}.xml`,
                source: synthesized.source,
                kind: 'slide',
                slideNumber: slide.slideNumber,
                paragraphSegments: synthesized.paragraphSegments,
            });
        }

        if (slide.notes.length > 0) {
            const label = `Slide ${slide.slideNumber} Notes`;
            const xmlNotes: LegacyPptXmlParagraph[] = slide.notes.map((text, idx) => {
                const segmentIndex = segments.length;
                segments.push({
                    id: segmentIndex,
                    source: text,
                    contextLabel: idx === 0 ? label : undefined,
                    pathLabel: label,
                    role: 'paragraph',
                });
                return {text, role: 'paragraph', segmentIndex};
            });
            const synthesized = synthesizePptxPartXml('notes', xmlNotes);
            parts.push({
                path: `ppt/notesSlides/notesSlide${slide.slideNumber}.xml`,
                source: synthesized.source,
                kind: 'notes',
                slideNumber: slide.slideNumber,
                paragraphSegments: synthesized.paragraphSegments,
            });
        }
    }

    return {segments, parts};
}
