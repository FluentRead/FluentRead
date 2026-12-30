/**
 * @file tests/documentUiPerformance.test.ts
 * 文件职责：验证文档翻译 UI 与多格式阅读器在大文件与高频流式翻译下的性能、缓存与边界正确性。
 * 主要内容：覆盖 delimitedReader/docxReader/jsonReader 的 WeakMap 结构索引与按页增量译文叠加、richPreviewSync 的 O(1) 节点索引与行内 Markdown 单段补丁、preview.ts 超大富文档四格式自动分页切片、epubPreviewAssets 零拷贝图片 Blob、useDocumentTasks 的 markRaw 译文数组与 rAF/后台 32ms 合帧调度器、DocumentSegmentEditor 的惰性索引与大文档 150ms 搜索防抖、PdfReader 的 readingPlans/outlineItems 缓存，以及 pdfPreview 的范围传输加载路径。
 * 模块边界：仅测试 UI 与阅读器纯模块及受控组件行为，不依赖真实网络或浏览器扩展宿主环境。
 */
import {dirname, resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import JSZip from 'jszip';
import {parseHTML} from 'linkedom';
import ts from 'typescript';
import {afterEach, describe, expect, it, vi} from 'vitest';
import * as vue from 'vue';
import {isReactive, markRaw, nextTick, watch} from 'vue';
import {compileScript, parse as parseSfc} from 'vue/compiler-sfc';
import {Config} from '@/src/core/config/model';
import * as catalog from '@/src/core/config/catalog';
import * as compositeTranslation from '@/src/core/config/compositeTranslation';
import * as featureModels from '@/src/core/config/featureModels';
import * as featureServices from '@/src/core/config/featureServices';
import * as serviceAvailability from '@/src/core/config/serviceAvailability';
import * as glossary from '@/src/core/glossary';
import * as languageCodes from '@/src/core/language/codes';
import * as pdfFigureImages from '@/src/features/document-translation/core/pdfFigureImages';
import {createPdfFigureImageWorkflow} from '@/src/features/document-translation/services/pdfFigureImageTranslate';
import {getPdfWorkspaceMessage} from '@/src/core/i18n/messages/pdfWorkspace';
import {hasDistinctTranslation} from '@/src/core/translation/result';
import * as downloadCopy from '@/src/app/document-translation/downloadCopy';
import * as glossaryCopy from '@/src/app/document-translation/glossaryCopy';
import * as materialResume from '@/src/app/document-translation/materialResume';
import * as documentCore from '@/src/features/document-translation/core/document';
import {parseDocument, renderDocument, type DocxDocumentPart, type ParsedDocument} from '@/src/features/document-translation/core/document';
import * as preview from '@/src/features/document-translation/core/preview';
import {
    createDocumentPreviewHtml,
    renderInlineMarkdownPreviewHtml,
    RICH_PREVIEW_PAGE_SIZE,
    RICH_PREVIEW_PAGINATION_THRESHOLD,
} from '@/src/features/document-translation/core/preview';
import {generateDocumentArchive} from '@/src/features/document-translation/services/archive';
import {createDocumentExportWorkflow} from '@/src/features/document-translation/services/exportWorkflow';
import {createDocumentHistoryCommitter} from '@/src/features/document-translation/services/historyCommitter';
import {createDocumentImportWorkflow} from '@/src/features/document-translation/services/importWorkflow';
import * as pdfOcr from '@/src/features/document-translation/services/pdfOcr';
import {createDocumentRecognitionWorkflow} from '@/src/features/document-translation/services/recognitionWorkflow';
import * as formatReaders from '@/src/features/document-translation/ui/formatReaders';
import {
    buildDelimitedGrid,
    buildDocxOutline,
    buildDocxRichBlocks,
    buildJsonGroupedRows,
    buildJsonTreeNodes,
    findDocxBlockPage,
    paginateDelimitedRows,
    paginateDocxBlocks,
} from '@/src/features/document-translation/ui/formatReaders';
import {resolveEpubChapterAssets} from '@/src/features/document-translation/ui/epubPreviewAssets';
import * as pdfWorkspaceModel from '@/src/features/document-translation/ui/pdfWorkspaceModel';
import * as presentation from '@/src/features/document-translation/ui/presentation';
import * as richPreviewSync from '@/src/features/document-translation/ui/richPreviewSync';
import {patchRichPreviewSegments, syncRichPreview} from '@/src/features/document-translation/ui/richPreviewSync';
import * as documentTasks from '@/src/features/document-translation/ui/useDocumentTasks';
import {
    createDocumentTaskState,
    createTranslationBatchScheduler,
    useDocumentTasks,
    type DocumentQueueItem,
} from '@/src/features/document-translation/ui/useDocumentTasks';
import {useConfigEditor} from '@/src/features/settings/model/useConfigEditor';
import * as materialPorts from '@/src/features/vocabulary/material/public';
import {TranslationRequestError, serializeTranslationError} from '@/src/services/translation/errors';
import {asArrayBufferBytes} from '@/src/shared/function/arrayBufferBytes';

vi.mock('webextension-polyfill', () => ({default: {runtime: {sendMessage: vi.fn()}, extension: {inIncognitoContext: false}}}));

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('UI reader WeakMap structural caching & O(pageSize) live overlays', () => {
    it('delimitedReader caches static CSV structure and overlays translations per visible page', () => {
        const lines = ['Header,Title,Count'];
        for (let row = 0; row < 2_500; row += 1) {
            lines.push(`Row ${row},Item ${row},${row}`);
        }
        const doc = parseDocument('large.csv', lines.join('\n'));
        const baseGrid = buildDelimitedGrid(doc, []);
        expect(baseGrid.totalRows).toBe(2_500);
        expect(baseGrid.headerRow).not.toBeNull();

        const translations = new Array<string>(doc.segments.length).fill('');
        translations[0] = '表头';
        translations[3] = '第0行';
        translations[105] = '第51行';

        const start = performance.now();
        for (let batch = 0; batch < 100; batch += 1) {
            translations[3] = `第0行-${batch}`;
            const page1 = paginateDelimitedRows(baseGrid, 1, 50, translations);
            expect(page1.headerRow?.cells[0].translation).toBe('表头');
            expect(page1.rows[0].cells[0].translation).toBe(`第0行-${batch}`);
        }
        const elapsedMs = performance.now() - start;
        expect(elapsedMs).toBeLessThan(1_000);

        // Page 2 does not re-materialize headerRow and overlays only page 2 rows.
        const page2 = paginateDelimitedRows(baseGrid, 2, 50, translations);
        expect(page2.headerRow).toBeUndefined();
        expect(page2.rows).toHaveLength(50);

        // No-header TSV with translations overlay.
        const noHeaderDoc = parseDocument('plain.tsv', 'Alpha\tBeta\nGamma\tDelta');
        const noHeaderGrid = buildDelimitedGrid(noHeaderDoc, [], {hasHeader: false});
        const noHeaderPage = paginateDelimitedRows(noHeaderGrid, 1, 50, ['甲', '乙', '丙', '丁']);
        expect(noHeaderPage.headerRow).toBeUndefined();
        expect(noHeaderPage.rows[0].cells[0].translation).toBe('甲');

        // Fallback when grid object was not created via buildDelimitedGrid.
        const detachedGrid = {...baseGrid};
        const fallbackPage = paginateDelimitedRows(detachedGrid, 1, 10, translations);
        expect(fallbackPage.rows).toHaveLength(10);
        expect(fallbackPage.headerRow).toBeUndefined();
    });

    it('docxReader caches XML/inline/pageRanges and overlays translations only on visible page', () => {
        const xmlParagraphs: string[] = [];
        const paragraphSegments: DocxDocumentPart['paragraphSegments'] = [];
        const segments: ParsedDocument['segments'] = [];
        for (let index = 0; index < 800; index += 1) {
            xmlParagraphs.push(`<w:p><w:r><w:t>Paragraph ${index}</w:t></w:r></w:p>`);
            paragraphSegments.push({paragraphIndex: index, segmentIndex: index});
            (segments as Array<ParsedDocument['segments'][number]>).push({
                id: index,
                source: `Paragraph ${index}`,
                role: index === 0 ? 'heading' : 'paragraph',
            });
        }
        // Add a small table at the end to cover table overlay path.
        const tableStart = xmlParagraphs.length;
        xmlParagraphs.push(
            '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
        );
        paragraphSegments.push({paragraphIndex: tableStart, segmentIndex: tableStart, table: {table: 0, row: 0, cell: 0}});
        (segments as Array<ParsedDocument['segments'][number]>).push({id: tableStart, source: 'Cell A', role: 'paragraph'});

        const part: DocxDocumentPart = {
            path: 'word/document.xml',
            source: `<w:document><w:body>${xmlParagraphs.join('')}</w:body></w:document>`,
            paragraphSegments,
        };

        const baseBlocks = buildDocxRichBlocks(part, segments, []);
        const translations = new Array<string>(segments.length).fill('');
        translations[0] = '标题 0';
        translations[tableStart] = '单元格 A';

        const start = performance.now();
        for (let batch = 0; batch < 100; batch += 1) {
            translations[1] = `段落 1-${batch}`;
            const page1 = paginateDocxBlocks(baseBlocks, 1, 50, translations);
            expect(page1.blocks[0].kind === 'paragraph' && page1.blocks[0].paragraph.translationText).toBe('标题 0');
            expect(page1.blocks[1].kind === 'paragraph' && page1.blocks[1].paragraph.translationText).toBe(`段落 1-${batch}`);
            // Untranslated paragraph reuses identical object reference.
            expect(page1.blocks[2]).toBe(baseBlocks[2]);
        }
        expect(performance.now() - start).toBeLessThan(1_000);

        // Last page contains the table block and overlays cell translation.
        const lastPageNumber = findDocxBlockPage(baseBlocks, tableStart, 50);
        const lastPage = paginateDocxBlocks(baseBlocks, lastPageNumber, 50, translations);
        const tableBlock = lastPage.blocks.find((b) => b.kind === 'table');
        expect(tableBlock?.kind === 'table' && tableBlock.rows[0].cells[0].paragraphs[0].translationText).toBe('单元格 A');

        // Clearing a previously translated block back to empty string updates cleanly.
        const preTranslated = buildDocxRichBlocks(part, segments, translations);
        const clearedPage = paginateDocxBlocks(preTranslated, 1, 50, []);
        expect(clearedPage.blocks[0].kind === 'paragraph' && clearedPage.blocks[0].paragraph.translationText).toBe('');

        // Outline reuses cached paragraphXmlList; detached blocks fall back cleanly.
        expect(buildDocxOutline([part], segments, translations)[0].translation).toBe('标题 0');
        const detachedBlocks = [...baseBlocks];
        expect(paginateDocxBlocks(detachedBlocks, 1, 10, translations).blocks).toHaveLength(10);
        expect(findDocxBlockPage(detachedBlocks, 0, 10)).toBe(1);

        // Paragraph whose index has no matching XML in source still overlays cleanly.
        const sparsePart: DocxDocumentPart = {
            path: 'word/header1.xml',
            source: '<w:hdr></w:hdr>',
            paragraphSegments: [{paragraphIndex: 5, segmentIndex: 0}],
        };
        const sparseBlocks = buildDocxRichBlocks(sparsePart, [{id: 0, source: 'Header text', role: 'header'}], []);
        const sparsePaged = paginateDocxBlocks(sparseBlocks, 1, 10, ['页眉文字']);
        expect(sparsePaged.blocks[0].kind === 'paragraph' && sparsePaged.blocks[0].paragraph.translationText).toBe('页眉文字');
    });

    it('jsonReader caches jsonEntries lookup maps across repeated page/tree queries', () => {
        const obj: Record<string, Record<string, string>> = {};
        for (let ns = 0; ns < 20; ns += 1) {
            const group: Record<string, string> = {};
            for (let k = 0; k < 200; k += 1) group[`key_${k}`] = `Message ${ns}-${k}`;
            obj[`ns_${ns}`] = group;
        }
        const doc = parseDocument('messages.json', JSON.stringify(obj));
        const translations = new Array<string>(doc.segments.length).fill('');
        const expanded = new Set<string>(['$', '$.ns_0']);

        const start = performance.now();
        for (let batch = 0; batch < 100; batch += 1) {
            translations[0] = `消息 0-${batch}`;
            const grouped = buildJsonGroupedRows(doc, translations, 1, 50);
            expect(grouped.groups[0].rows[0].translation).toBe(`消息 0-${batch}`);
            const nodes = buildJsonTreeNodes(doc, translations, expanded, {maxNodes: 40});
            expect(nodes.length).toBeLessThanOrEqual(40);
        }
        expect(performance.now() - start).toBeLessThan(1_000);

        // Empty jsonEntries fallback works cleanly.
        const emptyEntriesDoc: ParsedDocument = {...doc, jsonEntries: []};
        expect(buildJsonGroupedRows(emptyEntriesDoc, translations, 1, 5).groups[0].rows).toHaveLength(5);
        expect(buildJsonTreeNodes(emptyEntriesDoc, translations, expanded, {maxNodes: 5}).length).toBeGreaterThan(0);
    });
});

describe('richPreviewSync O(1) index, inline Markdown patching & large-doc pagination', () => {
    it('indexes segment elements in WeakMap, patches inline Markdown in place, and guards <gN> placeholders', () => {
        const md = Array.from({length: 40}, (_, i) => `Paragraph ${i}`).join('\n\n');
        const doc = parseDocument('doc.md', md);
        const html = createDocumentPreviewHtml(doc, [], 'bilingual');
        const dom = parseHTML(html).document as unknown as Document;
        const frame = {contentDocument: dom};

        const qsaSpy = vi.spyOn(dom.body, 'querySelectorAll');
        // Include a duplicate and a non-integer data-segment-id node to verify first-wins and integer guard.
        const ignoredInvalid = dom.createElement('div');
        ignoredInvalid.setAttribute('data-segment-id', 'not-a-number');
        const ignoredDuplicate = dom.createElement('div');
        ignoredDuplicate.setAttribute('data-segment-id', '0');
        dom.body.appendChild(ignoredInvalid);
        dom.body.appendChild(ignoredDuplicate);

        expect(patchRichPreviewSegments(frame, [
            {id: 0, source: 'Paragraph 0', translation: '包含 **加粗**、*斜体*、`代码` 和 [链接](https://example.com)'},
            {id: 1, source: 'Paragraph 1', translation: '普通译文'},
        ], {mode: 'bilingual', format: 'markdown', renderInlineMarkdown: renderInlineMarkdownPreviewHtml})).toBe(true);
        // Subsequent inline-Markdown patch on an existing translation node replaces prior child nodes cleanly.
        expect(patchRichPreviewSegments(frame, [
            {id: 0, source: 'Paragraph 0', translation: '更新后的 **强调** 与 `内联代码`'},
            {id: 2, source: 'Paragraph 2', translation: '第二段'},
        ], {mode: 'bilingual', format: 'markdown', renderInlineMarkdown: renderInlineMarkdownPreviewHtml})).toBe(true);
        expect(qsaSpy).toHaveBeenCalledTimes(1);

        const unit0 = dom.body.querySelector('[data-segment-id="0"] .reader-translation')!;
        expect(unit0.innerHTML).toContain('<strong>强调</strong>');
        expect(unit0.innerHTML).toContain('<code>内联代码</code>');

        // Unresolved <gN> inline markers must still fall back to full sync.
        expect(patchRichPreviewSegments(frame, [
            {id: 0, source: 'Paragraph 0', translation: '含 <g1>占位符</g1> 译文'},
        ], {mode: 'bilingual', format: 'markdown', renderInlineMarkdown: renderInlineMarkdownPreviewHtml})).toBe(false);

        // Restoring source with Markdown inline syntax in translated mode uses renderInlineMarkdown.
        const translatedDom = parseHTML(createDocumentPreviewHtml(parseDocument('a.md', 'Keep **bold**'), ['保留粗体'], 'translated')).document as unknown as Document;
        expect(patchRichPreviewSegments(
            {contentDocument: translatedDom},
            [{id: 0, source: 'Keep **bold**', translation: ''}],
            {mode: 'translated', format: 'markdown', renderInlineMarkdown: renderInlineMarkdownPreviewHtml},
        )).toBe(true);
        expect(translatedDom.body.querySelector('[data-segment-id="0"] .reader-source')?.innerHTML).toContain('<strong>bold</strong>');

        // Detached cached element triggers cache rebuild and returns false when gone.
        const unit2 = dom.body.querySelector('[data-segment-id="2"]')!;
        unit2.remove();
        expect(patchRichPreviewSegments(frame, [{id: 2, source: 'Paragraph 2', translation: '已移除'}], {mode: 'bilingual', format: 'markdown'})).toBe(false);

        // syncRichPreview invalidates the cached element map.
        const nextHtml = createDocumentPreviewHtml(doc, ['首段'], 'bilingual');
        expect(syncRichPreview(frame, nextHtml, (markup) => parseHTML(markup).document as unknown as Document)).toBe(true);
        expect(patchRichPreviewSegments(frame, [{id: 1, source: 'Paragraph 1', translation: '同步后补丁'}], {mode: 'bilingual', format: 'markdown'})).toBe(true);
    });

    it('paginates huge TXT, TeX, Markdown, and HTML previews via segmentRange while preserving global data-segment-id', () => {
        expect(RICH_PREVIEW_PAGINATION_THRESHOLD).toBe(1_000);
        expect(RICH_PREVIEW_PAGE_SIZE).toBe(200);

        // TXT pagination (1,200 segments -> slice page 2: [200, 400)).
        const txtDoc = parseDocument('huge.txt', Array.from({length: 1_200}, (_, i) => `Line ${i}`).join('\n\n'));
        const txtTranslations = new Array<string>(1_200);
        txtTranslations[200] = '第200行';
        const txtHtml = createDocumentPreviewHtml(txtDoc, txtTranslations, 'bilingual', {segmentRange: {start: 200, end: 400}});
        expect(txtHtml).toContain('data-segment-id="200"');
        expect(txtHtml).toContain('第200行');
        expect(txtHtml).toContain('data-segment-id="399"');
        expect(txtHtml).not.toContain('data-segment-id="199"');
        expect(txtHtml).not.toContain('data-segment-id="400"');

        // Full range passthrough returns full preview.
        const fullRangeHtml = createDocumentPreviewHtml(
            parseDocument('small.txt', 'A\n\nB'),
            ['甲', '乙'],
            'bilingual',
            {segmentRange: {start: 0, end: 10}},
        );
        expect(fullRangeHtml).toContain('data-segment-id="0"');
        expect(fullRangeHtml).toContain('data-segment-id="1"');

        // Markdown pagination preserves bilingualGroup boundaries (mid-line split) and handles ungrouped table cells.
        const mdLines = [
            'Intro paragraph',
            'Before `inlineCode` after',
            '| ColA | ColB |\n| --- | --- |\n| ValA | ValB |',
            'Outro paragraph',
        ];
        const mdDoc = parseDocument('paged.md', mdLines.join('\n\n'));
        // Mid-group end: range ends on segment 1 ("Before") while literal/segment 2 share its bilingualGroup.
        const mdMidEnd = createDocumentPreviewHtml(mdDoc, mdDoc.segments.map((s) => `译:${s.source}`), 'bilingual', {segmentRange: {start: 0, end: 2}});
        expect(mdMidEnd).toContain('inlineCode');
        // Mid-group start: range starts on segment 2 ("after") while segment 1 & literal share its bilingualGroup.
        const mdMidStart = createDocumentPreviewHtml(mdDoc, mdDoc.segments.map((s) => `译:${s.source}`), 'bilingual', {segmentRange: {start: 2, end: 4}});
        expect(mdMidStart).toContain('Before');
        // Ungrouped table cells (bilingualGroup === undefined) slice cleanly without throwing.
        const tableFirstIdx = mdDoc.segments.findIndex((s) => s.source.includes('ColA'));
        const mdTableSlice = createDocumentPreviewHtml(mdDoc, mdDoc.segments.map((s) => `译:${s.source}`), 'bilingual', {
            segmentRange: {start: tableFirstIdx, end: tableFirstIdx + 2},
        });
        expect(mdTableSlice).toContain('ColA');
        // Out-of-bounds empty range produces valid empty shell.
        const emptyMdSlice = createDocumentPreviewHtml(mdDoc, [], 'source', {segmentRange: {start: 99, end: 100}});
        expect(emptyMdSlice).toContain('<article class="markdown-article"');

        // HTML pagination slices parts and annotates global segment IDs.
        const htmlDoc = parseDocument('paged.html', '<html><body><p>Zero</p><p>One</p><p>Two</p><p>Three</p></body></html>');
        const htmlSlice = createDocumentPreviewHtml(htmlDoc, ['零', '一', '二', '三'], 'bilingual', {segmentRange: {start: 1, end: 3}});
        expect(htmlSlice).toContain('data-segment-id="1"');
        expect(htmlSlice).toContain('data-segment-id="2"');
        expect(htmlSlice).not.toContain('Zero');
        expect(htmlSlice).not.toContain('Three');

        // TeX pagination slices segments and preserves global segment IDs.
        const texDoc = parseDocument('paged.tex', '\\section{One}\n\nAlpha paragraph.\n\nBeta paragraph.\n\nGamma paragraph.');
        const texSlice = createDocumentPreviewHtml(texDoc, ['一', '甲', '乙', '丙'], 'bilingual', {segmentRange: {start: 1, end: 3}});
        expect(texSlice).toContain('data-segment-id="1"');
        expect(texSlice).toContain('data-segment-id="2"');
        expect(texSlice).not.toContain('data-segment-id="0"');
    });
});

describe('epubPreviewAssets zero-copy Blob creation', () => {
    it('creates image object URLs without cloning the extracted Uint8Array buffer', async () => {
        const zip = new JSZip();
        zip.file('OEBPS/ch1.xhtml', '<html><body><img src="img/pic.png"/></body></html>');
        zip.file('OEBPS/img/pic.png', new Uint8Array([137, 80, 78, 71]));
        const bytes = await zip.generateAsync({type: 'uint8array'});
        const sliceSpy = vi.spyOn(Uint8Array.prototype, 'slice');
        const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:zero-copy');
        const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

        const resolved = await resolveEpubChapterAssets(bytes, 'OEBPS/ch1.xhtml', '<html><body><img src="img/pic.png"/></body></html>');
        expect(resolved.blobUrls).toEqual(['blob:zero-copy']);
        expect(createObjectURL).toHaveBeenCalledOnce();
        // No Uint8Array.slice copy occurred inside resolveImageUrl.
        expect(sliceSpy).not.toHaveBeenCalled();
        resolved.revoke();
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:zero-copy');
    });
});

describe('useDocumentTasks markRaw translations & rAF/32ms batch coalescing', () => {
    it('keeps task.translations non-reactive via markRaw while notifying watchers on batch replace', async () => {
        const tasks = useDocumentTasks();
        // Setting translatedSegments while no task is active writes markRaw to emptyState cleanly.
        tasks.translatedSegments.value = ['idle'];
        expect(isReactive(tasks.translatedSegments.value)).toBe(false);

        const item: DocumentQueueItem = {
            ...createDocumentTaskState(),
            id: 1,
            name: 'big.txt',
            document: markRaw(parseDocument('big.txt', 'A\n\nB')),
        };
        tasks.documentQueue.value.push(item);
        tasks.activeDocumentId.value = 1;
        expect(isReactive(tasks.translatedSegments.value)).toBe(false);

        const changed = vi.fn();
        const stop = watch(tasks.translatedSegments, changed);
        tasks.setDocumentTranslationBatch([{id: 0, translation: '甲'}]);
        await nextTick();
        expect(changed).toHaveBeenCalledOnce();
        expect(isReactive(tasks.translatedSegments.value)).toBe(false);

        tasks.translatedSegments.value = ['甲', '乙'];
        await nextTick();
        expect(changed).toHaveBeenCalledTimes(2);
        expect(isReactive(tasks.translatedSegments.value)).toBe(false);
        stop();
    });

    it('coalesces rapid schedules via requestAnimationFrame and falls back to 32ms timer when hidden or without rAF', () => {
        vi.useFakeTimers();
        const flush = vi.fn();
        const rafCallbacks: FrameRequestCallback[] = [];
        const rafSpy = vi.fn((cb: FrameRequestCallback) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        });
        const cancelRafSpy = vi.fn();
        vi.stubGlobal('requestAnimationFrame', rafSpy);
        vi.stubGlobal('cancelAnimationFrame', cancelRafSpy);

        const scheduler = createTranslationBatchScheduler(flush, 32);
        expect(scheduler.isScheduled()).toBe(false);
        // Canceling while idle is a safe no-op.
        scheduler.cancel();
        scheduler.schedule();
        scheduler.schedule(); // duplicate schedule is coalesced
        expect(scheduler.isScheduled()).toBe(true);
        expect(rafSpy).toHaveBeenCalledTimes(1);

        // rAF firing flushes once and clears fallback timer.
        rafCallbacks.shift()!(16);
        expect(flush).toHaveBeenCalledTimes(1);
        expect(scheduler.isScheduled()).toBe(false);
        expect(cancelRafSpy).toHaveBeenCalledWith(1);
        vi.advanceTimersByTime(64);
        expect(flush).toHaveBeenCalledTimes(1);

        // Explicit cancel aborts both rAF and timer.
        scheduler.schedule();
        scheduler.cancel();
        expect(scheduler.isScheduled()).toBe(false);
        vi.advanceTimersByTime(64);
        expect(flush).toHaveBeenCalledTimes(1);

        // Hidden tab skips rAF and flushes via 32ms timer fallback.
        vi.stubGlobal('document', {visibilityState: 'hidden'});
        rafSpy.mockClear();
        scheduler.schedule();
        expect(rafSpy).not.toHaveBeenCalled();
        vi.advanceTimersByTime(32);
        expect(flush).toHaveBeenCalledTimes(2);
    });
});

describe('DocumentApp large-file notices, >100 MiB history skip, legacy Office routing & rich pagination', () => {
    const req = createRequire(import.meta.url);
    const appFile = 'src/app/document-translation/DocumentApp.vue';
    const workspaceFile = 'src/app/document-translation/DocumentWorkspace.vue';
    const appDescriptor = parseSfc(readFileSync(appFile, 'utf8'), {filename: appFile}).descriptor;
    const workspaceDescriptor = parseSfc(readFileSync(workspaceFile, 'utf8'), {filename: workspaceFile}).descriptor;
    const compiledApp = ts.transpileModule(compileScript(appDescriptor, {id: 'document-ui-perf-app-test'}).content, {
        compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true},
    }).outputText;
    const compiledWorkspace = ts.transpileModule(compileScript(workspaceDescriptor, {id: 'document-ui-perf-ws-test'}).content, {
        compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true},
    }).outputText;

    async function mountSplit(overrides: {
        parseDocumentFile?: (file: File) => Promise<ParsedDocument>;
        saveChecked?: () => Promise<Record<string, unknown>>;
    } = {}) {
        const unload: Array<() => void> = [];
        vi.stubGlobal('indexedDB', {});
        vi.stubGlobal('window', {
            matchMedia: () => ({matches: false}),
            removeEventListener: () => {},
            setTimeout,
            document: {createElement: () => ({click: vi.fn()})},
        });
        const parseFile = overrides.parseDocumentFile ?? (async (input: File) => parseDocument(input.name, await input.text()));
        const saveChecked = overrides.saveChecked ?? (async () => ({status: 'saved', version: 1}));
        const api = {
            ...materialPorts, ...catalog, ...compositeTranslation, ...featureModels, ...featureServices,
            ...serviceAvailability, ...pdfFigureImages,
            ...documentCore, ...presentation, ...preview, ...richPreviewSync, ...formatReaders,
            ...pdfOcr, ...documentTasks, ...pdfWorkspaceModel, ...glossary,
            getPdfWorkspaceMessage, useConfigEditor,
            documentGlossaryDestinations: () => [],
            applyInterfaceFont: () => 'system',
            applyInterfaceReducedMotion: () => {},
            loadWorkspaceApi: async () => api,
            loadBilingualArchive: async () => ({restoreDocumentFromBilingualArchive: () => null, exportDocumentBilingualArchive: async () => ({html: '', fileName: 'archive.html', skippedAssets: 0})}),
            materialGet: async () => undefined,
            createPdfFigureImageWorkflow,
            createPdfFigureImagePorts: () => ({}),
            translatePdfFigureLabels: async () => [],
            createDocumentMaterialId: (id: string) => id,
            mountDocumentReencounter: () => () => {},
            personalCorrections: {list: async () => [], save: async () => {}, remove: async () => {}},
            isReadingMemoryEnabled: () => false,
            canPromoteToGlossary: () => false,
            promoteTermToGlossary: async () => ({ok: false}),
            resolvePersonalCorrectionBatch: async () => [],
            createPdfPageRecognizer: () => async () => [],
            recognizeHybridPdfRegions: async (doc: unknown) => doc,
            hasDistinctTranslation, Config, TranslationRequestError, serializeTranslationError,
            createDocumentImportWorkflow, createDocumentRecognitionWorkflow, createDocumentExportWorkflow,
            documentRetryBackoff: {maxWaitMs: 0}, createDocumentHistoryCommitter,
            createDocumentHistory: () => ({
                list: async () => [],
                listChecked: async () => ({status: 'ok', entries: []}),
                load: async () => null,
                loadChecked: async () => ({status: 'ok', record: null, version: 0}),
                save: async () => true,
                saveChecked,
                remove: async () => false,
                removeChecked: async () => ({status: 'unavailable'}),
                clear: async () => false,
            }),
            documentHistoryId: async () => 'hist-large-1',
            DOCUMENT_HISTORY_MAX_SINGLE_FILE_BYTES: 100 * 1024 * 1024,
            parseDocumentFile: parseFile,
            translateDocumentSegments: async () => {},
            createDocumentDownload: async () => ({data: '', fileName: 'out.txt', mimeType: 'text/plain'}),
            generateDocumentArchive, asArrayBufferBytes,
            buildGlossaryRevision: () => '', runtimeConfig: new Config(), configReady: Promise.resolve(),
            subscribeConfig: () => () => {}, requestConfigPatch: async () => undefined,
            getMissingCredentialMessage: () => '', getTranslationServiceUnavailableMessage: () => '',
            supportsTranslationGlossary: () => false,
            getCustomOpenAIProvider: () => undefined,
            filterAvailableTranslationServices: (items: unknown) => items,
            withCustomOpenAIServiceOptions: (items: unknown) => items,
            createReadAlongHighlighter: () => ({highlight: () => {}, clear: () => {}, dispose: () => {}}),
            createReadAlongController: () => ({play: () => {}, pause: () => {}, resume: () => {}, stop: () => {}, next: () => {}, prev: () => {}, seek: () => {}, setRate: () => {}, setTrack: () => {}, updateQueue: () => {}, getState: () => ({phase: 'idle', index: 0, total: 0, rate: 1, track: 'source'}), dispose: () => {}}),
            buildReadAlongQueue: () => [],
            ReadAlongBar: {},
            UiSelectLite: {},
            GlossaryLibrarySelect: {},
            READ_ALONG_PORT_NAME: 'fluentReadReadAlong',
            BILINGUAL_ARCHIVE_MANIFEST_MIME: 'application/vnd.fluentread.bilingual-archive+json',
            exportDocumentBilingualArchive: async () => ({html: '', fileName: 'archive.html', skippedAssets: 0}),
            restoreDocumentFromBilingualArchive: () => null,
            useUiI18n: () => ({
                language: vue.ref('zh-CN'),
                t: (key: string, params?: Record<string, unknown>) => params ? `${key}:${JSON.stringify(params)}` : key,
                translateLegacy: (text: string) => text,
            }),
        };
        const localModuleCache = new Map<string, Record<string, any>>();
        const loadModule = (id: string, fromFile: string): any => {
            if (id === 'vue') return {...vue, onMounted: () => {}, onUnmounted: (fn: () => void) => unload.push(fn)};
            if (id === './index' || id === './workspaceApi' || id === '../workspaceApi' || id === '@/src/app/document-translation' || id === '@/src/app/document-translation/workspaceApi' || id === '@/src/core/translation/result') return api;
            if (id === './downloadCopy') return downloadCopy;
            if (id === './glossaryCopy') return glossaryCopy;
            if (id === './materialResume' || id === '../materialResume') return materialResume;
            if (id === '@/src/core/language/codes') return languageCodes;
            if (id === 'webextension-polyfill') return {runtime: {sendMessage: vi.fn()}, extension: {inIncognitoContext: false}};
            if (id.startsWith('element-plus') || id.endsWith('.css') || id.endsWith('.vue')) return {};
            if (id.startsWith('./') || id.startsWith('../')) {
                const candidate = resolve(dirname(fromFile), `${id}.ts`);
                if (localModuleCache.has(candidate)) return localModuleCache.get(candidate)!;
                const localExports: Record<string, any> = {};
                localModuleCache.set(candidate, localExports);
                const code = ts.transpileModule(readFileSync(candidate, 'utf8'), {
                    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true},
                }).outputText;
                new Function('require', 'exports', code)((subId: string) => loadModule(subId, candidate), localExports);
                return localExports;
            }
            return req(id);
        };
        const appExports: Record<string, any> = {};
        new Function('require', 'exports', compiledApp)((id: string) => loadModule(id, resolve(appFile)), appExports);
        const wsExports: Record<string, any> = {};
        new Function('require', 'exports', compiledWorkspace)((id: string) => loadModule(id, resolve(workspaceFile)), wsExports);
        const scope = vue.effectScope();
        const appRaw = appExports.default.setup({}, {expose: () => {}});
        const appState = scope.run(() => vue.proxyRefs(appRaw))!;
        const wsProps = {
            config: appState.config,
            hydrated: true,
            configSaveError: '',
            isDark: false,
            materialPrivate: false,
            historyAvailable: true,
            historyMutationPending: false,
            documentTasks: appState.documentTasks,
            history: appState.history,
            historyCommitter: appState.historyCommitter,
            openingFile: false,
            downloadingPdf: false,
            importProgress: '',
            importRatio: 0,
            importError: '',
            pendingMaterialResumeId: '',
            saveConfigEditor: async () => {},
        };
        const wsRaw = scope.run(() => wsExports.default.setup(wsProps, {
            expose: () => {},
            emit: (event: string) => {
                if (event === 'persist-history') appState.persistHistory();
                if (event === 'schedule-history-save') appState.scheduleHistorySave();
            },
        }))!;
        const state = vue.proxyRefs({
            ...appRaw,
            ...wsRaw,
            loadFiles: appRaw.loadFiles,
            persistHistory: appRaw.persistHistory,
            scheduleHistorySave: appRaw.scheduleHistorySave,
            activeTask: appState.documentTasks.activeTask,
        });
        await nextTick();
        return {
            appState,
            state,
            cleanup: () => {
                unload.forEach((fn) => fn());
                scope.stop();
            },
        };
    }

    it('surfaces tiered limits, legacy Office format cards, >100 MiB history-skip notice, legacy readers, and rich pagination', async () => {
        const fakeDocParsed = (kind: 'doc' | 'xls' | 'ppt'): ParsedDocument => {
            if (kind === 'doc') {
                return {
                    fileName: 'legacy.doc',
                    format: 'doc',
                    label: 'DOC 文档',
                    segments: [{id: 0, source: 'Legacy Word Heading', role: 'heading'}],
                    parts: [],
                    binary: {
                        kind: 'doc',
                        bytes: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]),
                        parts: [{path: 'word/document.xml', source: '<w:document><w:body><w:p><w:r><w:t>Legacy Word Heading</w:t></w:r></w:p></w:body></w:document>', paragraphSegments: [{paragraphIndex: 0, segmentIndex: 0}]}],
                    },
                };
            }
            if (kind === 'xls') {
                return {
                    fileName: 'legacy.xls',
                    format: 'xls',
                    label: 'XLS 电子表格',
                    segments: [{id: 0, source: 'Revenue', role: 'paragraph'}],
                    parts: [],
                    binary: {
                        kind: 'xls',
                        bytes: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]),
                        sheets: [{
                            name: 'Summary',
                            path: 'xl/worksheets/sheet1.xml',
                            source: '<worksheet/>',
                            cellSegments: [{cellRef: 'A1', kind: 'inline', segmentIndex: 0}],
                        }],
                    },
                };
            }
            return {
                fileName: 'legacy.ppt',
                format: 'ppt',
                label: 'PPT 演示文稿',
                segments: [{id: 0, source: 'Slide One Title', role: 'heading'}],
                parts: [],
                binary: {
                    kind: 'ppt',
                    bytes: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]),
                    parts: [{
                        path: 'ppt/slides/slide1.xml',
                        source: '<p:sld/>',
                        kind: 'slide',
                        slideNumber: 1,
                        paragraphSegments: [{paragraphIndex: 0, segmentIndex: 0}],
                    }],
                },
            };
        };

        const hugeTxt = Array.from({length: 3_050}, (_, i) => `Paragraph ${i}`).join('\n\n');
        const {appState, state, cleanup} = await mountSplit({
            parseDocumentFile: async (input: File) => {
                if (input.name.endsWith('.doc')) return fakeDocParsed('doc');
                if (input.name.endsWith('.xls')) return fakeDocParsed('xls');
                if (input.name.endsWith('.ppt')) return fakeDocParsed('ppt');
                return parseDocument(input.name, await input.text());
            },
            saveChecked: async () => ({status: 'saved', version: 1, payloadSkipped: true}),
        });

        try {
            // Landing exposes tiered limits (12 rainbow format sticker chips removed in Wave 3).
            expect(appState.landingSizeLimitText).toContain('document.landing.sizeLimitTiered');
            expect(appState.landingSizeLimitText).toContain(String(Math.round(documentCore.PDF_MAX_BYTES / 1024 / 1024)));
            expect(appState.landingSizeLimitText).toContain(String(Math.round(documentCore.PPTX_MAX_BYTES / 1024 / 1024)));
            expect(appState.landingSizeLimitText).toContain(String(Math.round(documentCore.RICH_DOCUMENT_MAX_BYTES / 1024 / 1024)));
            expect(appState.landingSizeLimitText).toContain(String(Math.round(documentCore.DOCUMENT_MAX_BYTES / 1024 / 1024)));

            // Legacy .doc / .xls / .ppt route to their matching structured readers + show export notice.
            const makeFile = (name: string, size = 128, text = '') => ({
                name,
                size,
                text: async () => text,
                arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
            }) as unknown as File;

            await state.loadFiles([makeFile('legacy.doc')]);
            expect(state.isDocxDocument).toBe(true);
            expect(state.legacyOfficeExportNotice).toContain('document.landing.legacyOfficeExportNote');
            expect(state.outlineRows).toHaveLength(1);

            await state.loadFiles([makeFile('legacy.xls')]);
            expect(state.isXlsxDocument).toBe(true);
            expect(state.xlsxSheets).toHaveLength(1);
            expect(state.legacyOfficeExportNotice).toContain('"target":"xlsx"');

            await state.loadFiles([makeFile('legacy.ppt')]);
            expect(state.isPptxDocument).toBe(true);
            expect(state.legacyOfficeExportNotice).toContain('"target":"pptx"');

            // >3,000-segment TXT triggers rich preview pagination, largeFileNoticeMessage,
            // and >100 MiB payloadSkipped without flipping historyReadUnavailable.
            await state.loadFiles([makeFile('massive.txt', hugeTxt.length, hugeTxt)]);
            await nextTick();
            expect(state.richPaginated).toBe(true);
            const firstPageHtml = state.buildRichPreview();
            expect(firstPageHtml).toContain('Paragraph 0');
            expect(firstPageHtml).toContain(`Paragraph ${RICH_PREVIEW_PAGE_SIZE - 1}`);
            expect(firstPageHtml).not.toContain(`Paragraph ${RICH_PREVIEW_PAGE_SIZE}`);
            expect(state.readerPageCount).toBe(Math.ceil(3_050 / RICH_PREVIEW_PAGE_SIZE));
            expect(state.largeFileNoticeMessage).toContain('document.landing.largeFileNotice');
            // Triggering a segment edit and flushing history commits through historyCommitter -> saveChecked({payloadSkipped: true})
            // without marking historyReadUnavailable.
            state.editSegment(0, '第一段译文');
            state.persistHistory();
            await vi.waitFor(() => {
                expect(state.activeTask.historyPayloadSkipped).toBe(true);
            });
            expect(state.activeTask.historyReadUnavailable).toBeFalsy();
            expect(state.historyPayloadSkippedNotice).toContain('document.landing.largeFileHistorySkip');

            // Locating a segment on page 3 automatically flips readerPage to 3.
            await state.locateSegmentInReader(450);
            expect(state.readerPage).toBe(3);
        } finally {
            cleanup();
        }
    });

    it('preserves shifted markdownCodeBlocks and markdownTables in paginated slices, renders bounded JSON without cloning, strips nested Word fields, and renders EPUB chapters once', async () => {
        const md = [
            'Lead paragraph',
            '',
            'Second intro',
            '',
            '```ts',
            'const answer = 42;',
            '```',
            '',
            '| Col1 | Col2 |',
            '| --- | --- |',
            '| Val1 | Val2 |',
            '',
            'Tail paragraph',
        ].join('\n');
        const mdDoc = parseDocument('wave2.md', md);
        const tailIdx = mdDoc.segments.findIndex(seg => seg.source.includes('Tail'));
        const sliced = createDocumentPreviewHtml(
            mdDoc,
            mdDoc.segments.map(seg => `译:${seg.source}`),
            'bilingual',
            {segmentRange: {start: 1, end: tailIdx + 1}},
        );
        expect(sliced).toContain('<figure class="reader-code"');
        expect(sliced).toContain('const answer = 42;');
        expect(sliced).toContain('class="markdown-preview-table"');
        expect(sliced).toContain('Val1');

        // Bounded JSON output must match full clone+stringify slice across nested objects, arrays, empty containers, and truncation.
        const jsonInput = {
            title: 'Hello world',
            emptyObj: {},
            emptyArr: [],
            nested: {
                items: ['Alpha', 123, true, null, {deep: 'Beta'}],
            },
            skipped: undefined,
            arrUndef: [undefined],
        };
        const jsonDoc = parseDocument('sample.json', JSON.stringify(jsonInput));
        jsonDoc.jsonValue = jsonInput;
        const jsonTranslations = jsonDoc.segments.map(seg => `译:${seg.source}`);
        const fullJson = renderDocument(jsonDoc, jsonTranslations, 'bilingual');
        for (let maxLen = 1; maxLen <= fullJson.length + 1; maxLen += 1) {
            expect(renderDocument(jsonDoc, jsonTranslations, 'bilingual', maxLen)).toBe(fullJson.slice(0, maxLen));
        }

        // Nested Word field codes via integer instructionDepth + bitmask (incl. duplicate \u0014 in result state).
        const {stripWordFieldCodes} = await import('@/src/features/document-translation/core/legacyDoc');
        expect(stripWordFieldCodes('pre \u0013 outer \u0013 inner \u0014 innerRes \u0015 \u0014 outerRes \u0015 post')).toBe('pre  outerRes  post');
        expect(stripWordFieldCodes('\u0013 cmd \u0014 keep \u0013 sub \u0014 subKeep \u0015 end \u0015')).toBe(' keep  subKeep  end ');
        expect(stripWordFieldCodes('\u0013 cmd \u0014 res \u0014 more \u0015')).toBe(' res  more ');
        expect(stripWordFieldCodes('\u0014\u0015literal')).toBe('literal');

        // Legacy markdown doc without markdownCodeBlocks/markdownTables slices cleanly.
        const legacyMd = {...mdDoc, markdownCodeBlocks: undefined, markdownTables: undefined};
        expect(createDocumentPreviewHtml(legacyMd, legacyMd.segments.map(seg => seg.source), 'source', {segmentRange: {start: 1, end: 2}})).toContain('Second intro');

        // Single-pass parsePptxPartXml & renderPptxPartXml edge cases: non-title p:ph, missing type, non-positive sz, empty/whitespace runs, unknown child, a:br, cdata, malformed XML.
        const {parsePptxPartXml, renderPptxPartXml} = await import('@/src/features/document-translation/core/pptxXml');
        expect(parsePptxPartXml(
            '<?xml version="1.0"?><p:sld><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/><p:ph/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:rPr sz="0"><a:latin/></a:rPr><a:t> </a:t></a:r><a:r><a:t></a:t></a:r><a:br/><a:r><a:rPr sz="2400"/><a:t><![CDATA[Big]]></a:t></a:r></a:p></p:txBody></p:sp></p:sld>',
            'slide',
        )).toEqual([{paragraphIndex: 0, text: 'Big', role: 'heading'}]);
        expect(parsePptxPartXml('<p:sld><a:p><a:r><a:t>Keep', 'slide')).toEqual([]);
        const renderedPptx = renderPptxPartXml(
            '<a:p><a:ln/><a:r><a:rPr sz="0"/><a:t/></a:r><a:r/><a:br/><a:r><a:rPr sz="1800"/><a:t>Hi</a:t></a:r></a:p>',
            [{paragraphIndex: 0, segmentIndex: 0}],
            [{source: 'Hi'}],
            ['你好'],
            'translated',
        );
        expect(renderedPptx).toContain('你好');

        // EPUB bilingual export renders each chapter via renderDocument exactly once (no second pass for TOC headings).
        const JSZip = (await import('jszip')).default;
        const docMod = await import('@/src/features/document-translation/core/document');
        const {parseEpub, renderEpub} = await import('@/src/features/document-translation/services/epubBinary');
        const epubBytes = await new JSZip()
            .file('mimetype', 'application/epub+zip', {compression: 'STORE'})
            .file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>')
            .file('OPS/book.opf', '<package version="3.0"><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>')
            .file('OPS/nav.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="c1.xhtml#h1">Chapter</a></li></ol></nav></body></html>')
            .file('OPS/c1.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><!-- <h1>Ignored</h1> --><script><![CDATA[const x = "<h1>No</h1>";]]></script><h1 id="h1"><br/>Chapter<!-- inside --></h1><h2/><h2> <!-- c --> </h2><p>Body paragraph</p></body></html>')
            .generateAsync({type: 'uint8array'});
        const epubDoc = await parseEpub('toc.epub', epubBytes);
        const renderSpy = vi.spyOn(docMod, 'renderDocument');
        try {
            const out = await renderEpub(epubDoc, ['第一章', '正文段落'], 'bilingual', {});
            expect(renderSpy).toHaveBeenCalledTimes(1);
            const reopened = await JSZip.loadAsync(out);
            expect(await reopened.file('OPS/nav.xhtml')!.async('string')).toContain('第一章');
        } finally {
            renderSpy.mockRestore();
        }
    });
});
