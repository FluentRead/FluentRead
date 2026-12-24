/**
 * @file src/features/document-translation/core/ooxmlSynthesize.ts
 * 文件职责：将旧版 `.doc`、`.ppt`、`.xls` 解析得到的统一结构化内容合成为符合 OOXML 规范的部件 XML 与最小可编辑 `.docx`/`.pptx`/`.xlsx` 包条目映射。
 * 主要内容：提供 XML 非法字符过滤与转义、Word 段落/表格部件合成、Excel 行列坐标转换与支持自动换行的工作表合成、PowerPoint 幻灯片/备注合成，以及完整的关系清单与内容类型构建器。
 * 模块边界：无 JSZip 或浏览器 I/O 副作用的纯字符串合成模块，仅生成规范 XML 与文件路径映射，实际 ZIP 打包归 services/legacyOfficeBinary 负责。
 */
import type {
    DocxDocumentPart,
    DocumentSegment,
    PptxDocumentPart,
    XlsxDocumentSheet,
} from './formats/shared';

export function sanitizeXmlText(value: string): string {
    return value.replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '');
}

export function escapeXml(value: string): string {
    return sanitizeXmlText(value)
        .replace(/&/gu, '&amp;')
        .replace(/</gu, '&lt;')
        .replace(/>/gu, '&gt;')
        .replace(/"/gu, '&quot;')
        .replace(/'/gu, '&apos;');
}

export interface LegacyDocXmlParagraph {
    kind: 'paragraph';
    text: string;
    segmentIndex: number;
    role: NonNullable<DocumentSegment['role']>;
    headingLevel?: number;
}

export interface LegacyDocXmlTable {
    kind: 'table';
    rows: ReadonlyArray<ReadonlyArray<ReadonlyArray<{text: string; segmentIndex: number; role: NonNullable<DocumentSegment['role']>}>>>;
}

export type LegacyDocXmlBlock = LegacyDocXmlParagraph | LegacyDocXmlTable;

function buildWordRuns(text: string): string {
    const tokens = sanitizeXmlText(text).replace(/\r\n?/gu, '\n').split(/(\n|\t)/u);
    const pieces = tokens.map((token) => {
        if (token === '\n') return '<w:br/>';
        if (token === '\t') return '<w:tab/>';
        return token ? `<w:t xml:space="preserve">${escapeXml(token)}</w:t>` : '';
    }).join('');
    return `<w:r>${pieces || '<w:t></w:t>'}</w:r>`;
}

function buildWordParagraphProperties(role: NonNullable<DocumentSegment['role']>, headingLevel?: number): string {
    if (role === 'title') return '<w:pPr><w:pStyle w:val="Title"/></w:pPr>';
    if (role === 'heading') {
        const level = headingLevel && headingLevel >= 1 && headingLevel <= 6 ? headingLevel : 2;
        return `<w:pPr><w:pStyle w:val="Heading${level}"/></w:pPr>`;
    }
    if (role === 'list-item') return '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>';
    return '';
}

export function synthesizeDocxPartXml(
    blocks: readonly LegacyDocXmlBlock[],
    rootKind: 'document' | 'hdr' | 'ftr' | 'footnotes' | 'endnotes',
): {source: string; paragraphSegments: DocxDocumentPart['paragraphSegments']} {
    const paragraphSegments: DocxDocumentPart['paragraphSegments'] = [];
    const chunks: string[] = [];
    let paragraphIndex = 0;
    let tableIndex = 0;

    for (const block of blocks) {
        if (block.kind === 'paragraph') {
            const pPr = buildWordParagraphProperties(block.role, block.headingLevel);
            chunks.push(`<w:p>${pPr}${buildWordRuns(block.text)}</w:p>`);
            paragraphSegments.push({paragraphIndex, segmentIndex: block.segmentIndex});
            paragraphIndex += 1;
            continue;
        }
        const currentTable = tableIndex;
        tableIndex += 1;
        const rowXmls: string[] = [];
        block.rows.forEach((cells, rowIdx) => {
            const cellXmls: string[] = [];
            cells.forEach((cellParagraphs, cellIdx) => {
                const pXmls: string[] = [];
                if (cellParagraphs.length === 0) {
                    pXmls.push('<w:p/>');
                    paragraphIndex += 1;
                } else {
                    for (const item of cellParagraphs) {
                        pXmls.push(`<w:p>${buildWordRuns(item.text)}</w:p>`);
                        paragraphSegments.push({
                            paragraphIndex,
                            segmentIndex: item.segmentIndex,
                            table: {table: currentTable, row: rowIdx, cell: cellIdx},
                        });
                        paragraphIndex += 1;
                    }
                }
                cellXmls.push(`<w:tc>${pXmls.join('')}</w:tc>`);
            });
            rowXmls.push(`<w:tr>${cellXmls.join('')}</w:tr>`);
        });
        chunks.push(`<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:color="D0D7DE"/><w:left w:val="single" w:sz="4" w:color="D0D7DE"/><w:bottom w:val="single" w:sz="4" w:color="D0D7DE"/><w:right w:val="single" w:sz="4" w:color="D0D7DE"/><w:insideH w:val="single" w:sz="4" w:color="D0D7DE"/><w:insideV w:val="single" w:sz="4" w:color="D0D7DE"/></w:tblBorders></w:tblPr>${rowXmls.join('')}</w:tbl>`);
    }

    const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
    const body = chunks.join('');
    let source: string;
    if (rootKind === 'document') {
        source = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${ns}><w:body>${body}<w:sectPr/></w:body></w:document>`;
    } else if (rootKind === 'hdr' || rootKind === 'ftr') {
        source = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:${rootKind} ${ns}>${body}</w:${rootKind}>`;
    } else {
        const itemTag = rootKind === 'footnotes' ? 'footnote' : 'endnote';
        source = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:${rootKind} ${ns}><w:${itemTag} w:id="1">${body}</w:${itemTag}></w:${rootKind}>`;
    }
    return {source, paragraphSegments};
}

const MINIMAL_WORD_STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:b/><w:sz w:val="40"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:pPr><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:pPr><w:outlineLvl w:val="3"/></w:pPr><w:rPr><w:b/><w:sz w:val="22"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading5"><w:name w:val="heading 5"/><w:pPr><w:outlineLvl w:val="4"/></w:pPr><w:rPr><w:b/><w:sz w:val="20"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading6"><w:name w:val="heading 6"/><w:pPr><w:outlineLvl w:val="5"/></w:pPr><w:rPr><w:b/><w:sz w:val="20"/></w:rPr></w:style>
</w:styles>`;

export function buildMinimalDocxPackage(renderedParts: ReadonlyArray<{path: string; xml: string}>): Record<string, string> {
    const entries: Record<string, string> = {};
    const overrides: string[] = [
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
    ];
    const docRels: string[] = [
        '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    ];
    const sectRefs: string[] = [];
    let hasMainDoc = false;

    for (const part of renderedParts) {
        entries[part.path] = part.xml;
        if (part.path === 'word/document.xml') {
            hasMainDoc = true;
            continue;
        }
        const fileName = part.path.replace(/^word\//u, '');
        if (/^header\d+\.xml$/iu.test(fileName)) {
            const relId = `rId_${fileName.replace(/\W/gu, '')}`;
            overrides.push(`<Override PartName="/${part.path}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>`);
            docRels.push(`<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="${fileName}"/>`);
            sectRefs.push(`<w:headerReference w:type="default" r:id="${relId}"/>`);
        } else if (/^footer\d+\.xml$/iu.test(fileName)) {
            const relId = `rId_${fileName.replace(/\W/gu, '')}`;
            overrides.push(`<Override PartName="/${part.path}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>`);
            docRels.push(`<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="${fileName}"/>`);
            sectRefs.push(`<w:footerReference w:type="default" r:id="${relId}"/>`);
        } else if (fileName === 'footnotes.xml') {
            overrides.push(`<Override PartName="/${part.path}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>`);
            docRels.push('<Relationship Id="rIdFootnotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>');
        } else if (fileName === 'endnotes.xml') {
            overrides.push(`<Override PartName="/${part.path}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml"/>`);
            docRels.push('<Relationship Id="rIdEndnotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes" Target="endnotes.xml"/>');
        }
    }

    if (!hasMainDoc) {
        entries['word/document.xml'] = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p/><w:sectPr/></w:body></w:document>';
    }
    if (sectRefs.length > 0) {
        entries['word/document.xml'] = entries['word/document.xml'].replace('<w:sectPr/>', `<w:sectPr>${sectRefs.join('')}</w:sectPr>`);
    }

    entries['[Content_Types].xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`;
    entries['_rels/.rels'] = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
    entries['word/_rels/document.xml.rels'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${docRels.join('')}</Relationships>`;
    entries['word/styles.xml'] = MINIMAL_WORD_STYLES_XML;
    return entries;
}

export function columnIndexToLetters(columnIndex: number): string {
    if (!Number.isFinite(columnIndex) || columnIndex < 0) return 'A';
    let value = Math.floor(columnIndex) + 1;
    let letters = '';
    while (value > 0) {
        const rem = (value - 1) % 26;
        letters = String.fromCharCode(65 + rem) + letters;
        value = Math.floor((value - 1) / 26);
    }
    return letters;
}

export interface LegacyXlsCell {
    row: number;
    col: number;
    kind: 'string' | 'number' | 'boolean' | 'formula';
    value: string;
    formula?: string;
    segmentIndex?: number;
}

export function synthesizeXlsxWorksheetXml(
    cells: readonly LegacyXlsCell[],
): {source: string; cellSegments: XlsxDocumentSheet['cellSegments']} {
    const byRow = new Map<number, LegacyXlsCell[]>();
    for (const cell of cells) {
        const list = byRow.get(cell.row);
        if (list) list.push(cell);
        else byRow.set(cell.row, [cell]);
    }
    const rowIndexes = [...byRow.keys()].sort((left, right) => left - right);
    const cellSegments: XlsxDocumentSheet['cellSegments'] = [];
    const rowXmls: string[] = [];

    for (const rowIdx of rowIndexes) {
        const rowCells = byRow.get(rowIdx)!.sort((left, right) => left.col - right.col);
        const cellXmls: string[] = [];
        for (const cell of rowCells) {
            const cellRef = `${columnIndexToLetters(cell.col)}${rowIdx + 1}`;
            if (cell.kind === 'string') {
                const styleAttr = cell.segmentIndex !== undefined ? ' s="1"' : '';
                cellXmls.push(`<c r="${cellRef}"${styleAttr} t="inlineStr"><is><t xml:space="preserve">${escapeXml(cell.value)}</t></is></c>`);
                if (cell.segmentIndex !== undefined) {
                    cellSegments.push({cellRef, kind: 'inline', segmentIndex: cell.segmentIndex});
                }
            } else if (cell.kind === 'number') {
                cellXmls.push(`<c r="${cellRef}"><v>${escapeXml(cell.value)}</v></c>`);
            } else if (cell.kind === 'boolean') {
                cellXmls.push(`<c r="${cellRef}" t="b"><v>${cell.value === '1' ? '1' : '0'}</v></c>`);
            } else {
                const formulaTag = cell.formula ? `<f>${escapeXml(cell.formula)}</f>` : '';
                const valueTag = cell.value ? `<v>${escapeXml(cell.value)}</v>` : '';
                const typeAttr = cell.value && !/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/iu.test(cell.value) ? ' t="str"' : '';
                cellXmls.push(`<c r="${cellRef}"${typeAttr}>${formulaTag}${valueTag}</c>`);
            }
        }
        rowXmls.push(`<row r="${rowIdx + 1}">${cellXmls.join('')}</row>`);
    }

    const source = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXmls.join('')}</sheetData></worksheet>`;
    return {source, cellSegments};
}

const MINIMAL_XLSX_STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf>
  </cellXfs>
</styleSheet>`;

export function buildMinimalXlsxPackage(
    sheets: ReadonlyArray<{name: string; path: string; xml: string}>,
): Record<string, string> {
    const entries: Record<string, string> = {};
    const sheetTags: string[] = [];
    const relTags: string[] = [
        '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    ];
    const overrides: string[] = [
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    ];

    sheets.forEach((sheet, index) => {
        const relId = `rId${index + 1}`;
        const target = sheet.path.replace(/^xl\//u, '');
        entries[sheet.path] = sheet.xml;
        sheetTags.push(`<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}" r:id="${relId}"/>`);
        relTags.push(`<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${target}"/>`);
        overrides.push(`<Override PartName="/${sheet.path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);
    });

    entries['[Content_Types].xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`;
    entries['_rels/.rels'] = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
    entries['xl/workbook.xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetTags.join('')}</sheets></workbook>`;
    entries['xl/_rels/workbook.xml.rels'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relTags.join('')}</Relationships>`;
    entries['xl/styles.xml'] = MINIMAL_XLSX_STYLES_XML;
    return entries;
}

export interface LegacyPptXmlParagraph {
    text: string;
    role: 'heading' | 'paragraph';
    segmentIndex: number;
}

function buildDrawingParagraph(text: string, fontSize: number, bold: boolean): string {
    const rPr = `<a:rPr lang="en-US" sz="${fontSize}"${bold ? ' b="1"' : ''}/>`;
    const lines = sanitizeXmlText(text).replace(/\r\n?/gu, '\n').split('\n');
    const runs = lines.map((line) => `<a:r>${rPr}<a:t>${escapeXml(line)}</a:t></a:r>`).join('<a:br/>');
    return `<a:p>${runs}<a:endParaRPr lang="en-US" sz="${fontSize}"/></a:p>`;
}

export function synthesizePptxPartXml(
    kind: 'slide' | 'notes',
    paragraphs: readonly LegacyPptXmlParagraph[],
): {source: string; paragraphSegments: PptxDocumentPart['paragraphSegments']} {
    const paragraphSegments: PptxDocumentPart['paragraphSegments'] = [];
    const ns = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';

    if (kind === 'notes') {
        const pXmls = paragraphs.map((item, index) => {
            paragraphSegments.push({paragraphIndex: index, segmentIndex: item.segmentIndex});
            return buildDrawingParagraph(item.text, 1200, false);
        });
        const source = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes ${ns}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr txBox="1"/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="685800"/><a:ext cx="5486400" cy="4114800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${pXmls.join('')}</p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
        return {source, paragraphSegments};
    }

    const headings = paragraphs.filter((item) => item.role === 'heading');
    const bodyItems = paragraphs.filter((item) => item.role !== 'heading');
    const shapes: string[] = [];
    let paragraphIndex = 0;

    if (headings.length > 0) {
        const headingXmls = headings.map((item) => {
            paragraphSegments.push({paragraphIndex, segmentIndex: item.segmentIndex});
            paragraphIndex += 1;
            return buildDrawingParagraph(item.text, 3200, true);
        });
        shapes.push(`<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="609600" y="365760"/><a:ext cx="10972800" cy="1143000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${headingXmls.join('')}</p:txBody></p:sp>`);
    }

    if (bodyItems.length > 0) {
        const bodyXmls = bodyItems.map((item) => {
            paragraphSegments.push({paragraphIndex, segmentIndex: item.segmentIndex});
            paragraphIndex += 1;
            return buildDrawingParagraph(item.text, 1800, false);
        });
        const topOffset = headings.length > 0 ? 1676400 : 457200;
        const height = headings.length > 0 ? 4648200 : 5867400;
        shapes.push(`<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="609600" y="${topOffset}"/><a:ext cx="10972800" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${bodyXmls.join('')}</p:txBody></p:sp>`);
    }

    const source = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld ${ns}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes.join('')}</p:spTree></p:cSld></p:sld>`;
    return {source, paragraphSegments};
}

const MINIMAL_PPTX_THEME_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2><a:accent1><a:srgbClr val="4F81BD"/></a:accent1><a:accent2><a:srgbClr val="C0504D"/></a:accent2><a:accent3><a:srgbClr val="9BBB59"/></a:accent3><a:accent4><a:srgbClr val="8064A2"/></a:accent4><a:accent5><a:srgbClr val="4BACC6"/></a:accent5><a:accent6><a:srgbClr val="F79646"/></a:accent6><a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>';
const MINIMAL_PPTX_MASTER_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>';
const MINIMAL_PPTX_LAYOUT_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>';

export function buildMinimalPptxPackage(
    renderedParts: ReadonlyArray<{path: string; kind: 'slide' | 'notes'; slideNumber: number; xml: string}>,
): Record<string, string> {
    const entries: Record<string, string> = {};
    const overrides: string[] = [
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
        '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
        '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
        '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    ];
    const presRels: string[] = [
        '<Relationship Id="rIdMaster1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
    ];
    const sldIdTags: string[] = [];

    const notesBySlideNumber = new Map<number, string>();
    for (const part of renderedParts) {
        entries[part.path] = part.xml;
        if (part.kind === 'notes') {
            notesBySlideNumber.set(part.slideNumber, part.path);
            overrides.push(`<Override PartName="/${part.path}" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`);
        }
    }

    let slideOrder = 0;
    for (const part of renderedParts) {
        if (part.kind !== 'slide') continue;
        slideOrder += 1;
        const relId = `rIdSlide${slideOrder}`;
        const target = part.path.replace(/^ppt\//u, '');
        const slideBase = part.path.slice(part.path.lastIndexOf('/') + 1);
        presRels.push(`<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="${target}"/>`);
        sldIdTags.push(`<p:sldId id="${255 + slideOrder}" r:id="${relId}"/>`);
        overrides.push(`<Override PartName="/${part.path}" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);

        const slideRels = [
            '<Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>',
        ];
        const notesPath = notesBySlideNumber.get(part.slideNumber);
        if (notesPath) {
            const notesBase = notesPath.slice(notesPath.lastIndexOf('/') + 1);
            slideRels.push(`<Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/${notesBase}"/>`);
            entries[`ppt/notesSlides/_rels/${notesBase}.rels`] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdSlide" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/${slideBase}"/></Relationships>`;
        }
        entries[`ppt/slides/_rels/${slideBase}.rels`] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slideRels.join('')}</Relationships>`;
    }

    entries['[Content_Types].xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`;
    entries['_rels/.rels'] = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>';
    entries['ppt/presentation.xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdMaster1"/></p:sldMasterIdLst><p:sldIdLst>${sldIdTags.join('')}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`;
    entries['ppt/_rels/presentation.xml.rels'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels.join('')}</Relationships>`;
    entries['ppt/slideMasters/slideMaster1.xml'] = MINIMAL_PPTX_MASTER_XML;
    entries['ppt/slideMasters/_rels/slideMaster1.xml.rels'] = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>';
    entries['ppt/slideLayouts/slideLayout1.xml'] = MINIMAL_PPTX_LAYOUT_XML;
    entries['ppt/slideLayouts/_rels/slideLayout1.xml.rels'] = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>';
    entries['ppt/theme/theme1.xml'] = MINIMAL_PPTX_THEME_XML;
    return entries;
}
