/**
 * @file tests/fuzzResilienceAndRegressions.test.ts
 * 文件职责：固化高风险解析器、DOM 抽取/恢复、站点规则、配置迁移/凭据绑定与流式翻译边界的确定性最小回归用例与有界模糊测试。
 * 主要内容：覆盖 15 个核心模块中定位到的真实崩溃、死循环/OOM、流挂起、原型链查找污染、NaN 传播与循环引用栈溢出根因修复，并以固定种子 mulberry32 PRNG 对五大攻击面执行快速、可复现的有界模糊测试。
 * 模块边界：全部在内存与 linkedom 中运行，不触及真实网络、文件系统或非确定性随机源。
 */
import JSZip from 'jszip';
import {parseHTML} from 'linkedom';
import {describe, expect, it, vi} from 'vitest';

import {
    buildBilingualArchiveHtml,
    stripActiveArchiveHtml,
} from '@/src/core/archive/bilingualHtmlArchiver';
import {
    BROWSER_SYNC_MANIFEST_KEY,
    BrowserSyncCodecError,
    decodeBrowserSyncPayload,
    encodeBrowserSyncPayload,
} from '@/src/core/config/browserSyncCodec';
import {dropCredentialsForChangedDestinations} from '@/src/core/config/credentialBinding';
import {mergeCustomBody} from '@/src/core/config/customBody';
import {parseCustomHeaders} from '@/src/core/config/customHeaders';
import {buildConfigDiff} from '@/src/core/config/diff';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {isConfigImportValid, prepareConfigForImport} from '@/src/core/config/transfer';
import {parseEpubCfi} from '@/src/core/epub/cfi';
import {identifyTextLanguage} from '@/src/core/language/identify';
import {parseReadingAnnotationResponse} from '@/src/core/messaging/readingAnnotation';
import {createPrivacyDetector} from '@/src/core/privacy/detect';
import {compileSiteRulePack} from '@/src/core/site-adaptation/compiler';
import {normalizeSelectorPatch} from '@/src/core/site-adaptation/customPatchRule';
import {canonicalizeJsonValue, parseSiteRuleDiffPatch} from '@/src/core/site-adaptation/deltaPatch';
import {parseSiteRulePack} from '@/src/core/site-adaptation/schema';
import {createSiteRuleMatcher, normalizeSiteDomains} from '@/src/core/site-rules/domain';
import {classifyApiKeyFailure, createApiKeyPool} from '@/src/core/translation/apiKeyPool';
import {normalizeDocumentInlineMarkers} from '@/src/core/translation/documentInlineMarkers';
import {protectDocumentMathText} from '@/src/core/translation/documentMathProtection';
import {decodeInlineCodeTranslation, parseInlineCodeSource} from '@/src/core/translation/inlineCodeMarkers';
import {encodeInlineMarkup, projectMarkupToClone} from '@/src/core/translation/markupAlignment';
import {validateNativeBatchResults} from '@/src/core/translation/nativeBatch';
import {
    isClearlyWrongLanguageResponse,
    isLikelyUntranslatedResponse,
} from '@/src/core/translation/resultValidation';
import {alignBilingualSentences} from '@/src/core/translation/sentenceAlignment';
import {
    applyTranslationsToSnapshot,
    createTranslationSourceSnapshot,
    parseTranslationSlots,
    serializeTranslationSlots,
} from '@/src/core/translation/serialization';
import {SafeXmlError, parseSafeXml} from '@/src/core/xml/safeXml';
import {readArxivPaperUrl} from '@/src/features/document-translation/core/arxivPaperUrl';
import {parseDocument, renderDocument} from '@/src/features/document-translation/core/document';
import {
    readEpubNavigation,
    resolveEpubNavigationTarget,
} from '@/src/features/document-translation/core/epubNavigation';
import {extractLegacyDocSectionsFromCfb} from '@/src/features/document-translation/core/legacyDoc';
import {extractLegacyPptSlidesFromCfb} from '@/src/features/document-translation/core/legacyPpt';
import {extractLegacyXlsSheetsFromCfb} from '@/src/features/document-translation/core/legacyXls';
import {extractHtmlFromMhtml, sniffOfficeContainer} from '@/src/features/document-translation/core/officeSniff';
import {parseOle2Cfb} from '@/src/features/document-translation/core/ole2Cfb';
import {columnIndexToLetters} from '@/src/features/document-translation/core/ooxmlSynthesize';
import {analyzePdfPageLayout} from '@/src/features/document-translation/core/pdfLayoutAnalysis';
import type {PdfLayoutAtom} from '@/src/features/document-translation/core/pdfLayoutGeometry';
import {pdfLayoutLines} from '@/src/features/document-translation/core/pdfLineGrouping';
import {createDocumentPreviewHtml} from '@/src/features/document-translation/core/preview';
import {parseRtfDocument} from '@/src/features/document-translation/core/rtf';
import {
    readEpubTocLevels,
    resolveEpubChapterAssets,
} from '@/src/features/document-translation/ui/epubPreviewAssets';
import {matchBilingualRemountOwners} from '@/src/features/full-page-translation/content/bilingualRemountMatching';
import {
    clearOrphanedTranslationArtifacts,
    normalizeOrphanedTranslationArtifacts,
} from '@/src/features/full-page-translation/content/orphanArtifacts';
import {parseWebDavProperties} from '@/src/platform/webdav/properties';
import {readOpenAICompatibleText} from '@/src/providers/translation/ai-sdk/openai-response-text';
import {readSseEvents} from '@/src/providers/translation/aiSse';
import {redactApiKeyError, runWithApiKeyRotation} from '@/src/services/translation/apiKeyRotation';
import {createIncrementalJsonlSegmentParser, parseCompactBatch} from '@/src/services/translation/compactBatch';

const ENCODER = new TextEncoder();

function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
    return items[Math.floor(rng() * items.length)]!;
}

function randomString(rng: () => number, maxLen: number): string {
    const alphabet = [
        'a', 'b', 'Z', '0', '9', ' ', '\t', '\n', '\r',
        '<', '>', '"', "'", '=', '/', '&', ';', '\\', '{', '}', '[', ']', '(', ')',
        '$', '%', '#', '!', '?', ':', ',', '.', '-', '_', '*', '~', '`',
        '\u0000', '\u200b', '\uD800', '\uDFFF', '中', '文', '🚀', 'é',
        '__proto__', 'constructor', 'toString', 'script', 'data:', 'javascript:',
    ];
    const length = Math.floor(rng() * maxLen);
    let out = '';
    for (let i = 0; i < length; i += 1) {
        out += pick(rng, alphabet);
    }
    return out;
}

function randomBytes(rng: () => number, maxLen: number): Uint8Array {
    const length = Math.floor(rng() * maxLen);
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) {
        bytes[i] = Math.floor(rng() * 256);
    }
    return bytes;
}

function makePdfAtom(overrides: Partial<PdfLayoutAtom> = {}): PdfLayoutAtom {
    return {
        text: 'Alpha',
        x: 10,
        y: 10,
        width: 30,
        height: 10,
        baseline: 20,
        fontSize: 10,
        fontFamily: 'serif',
        ...overrides,
    };
}

describe('Deterministic minimal regressions for fuzz-discovered crash root causes', () => {
    it('bilingualHtmlArchiver: terminates on unclosed quoted attribute values and sanitizes non-finite/fractional headingLevel', () => {
        expect(() => stripActiveArchiveHtml('<a "x=">ok</a>')).not.toThrow();
        expect(stripActiveArchiveHtml('<a href="https://example.com" "x=">ok</a>')).toContain('href="https://example.com"');
        expect(stripActiveArchiveHtml("<a 'x='>ok</a>")).toContain('ok');

        const {html} = buildBilingualArchiveHtml({
            title: 'Heading Edge Test',
            sourceUrl: 'https://example.com/doc',
            sourceKind: 'document',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            generatorVersion: '1.0.0',
            capturedAt: '2026-12-24T00:00:00.000Z',
            defaultView: 'bilingual',
            segments: [
                {id: 0, source: 'NaN heading', translation: '译1', role: 'heading', headingLevel: Number.NaN},
                {id: 1, source: 'Inf heading', translation: '译2', role: 'heading', headingLevel: Number.POSITIVE_INFINITY},
                {id: 2, source: 'Frac heading', translation: '译3', role: 'heading', headingLevel: 3.9},
                {id: 3, source: 'Low heading', translation: '译4', role: 'heading', headingLevel: 0},
                {id: 4, source: 'High heading', translation: '译5', role: 'heading', headingLevel: 99},
            ],
        });
        expect(html).not.toContain('<hNaN');
        expect(html).not.toContain('<hInfinity');
        expect(html).not.toContain('<h3.9');
        expect(html).toContain('<h1 class="fr-source">Low heading</h1>');
        expect(html).toContain('<h2 class="fr-source">NaN heading</h2>');
        expect(html).toContain('<h2 class="fr-source">Inf heading</h2>');
        expect(html).toContain('<h3 class="fr-source">Frac heading</h3>');
        expect(html).toContain('<h6 class="fr-source">High heading</h6>');
    });

    it('ooxmlSynthesize: columnIndexToLetters guards Infinity, NaN, negative, and fractional indices', () => {
        expect(columnIndexToLetters(Number.POSITIVE_INFINITY)).toBe('A');
        expect(columnIndexToLetters(Number.NEGATIVE_INFINITY)).toBe('A');
        expect(columnIndexToLetters(Number.NaN)).toBe('A');
        expect(columnIndexToLetters(-5)).toBe('A');
        expect(columnIndexToLetters(0)).toBe('A');
        expect(columnIndexToLetters(2.9)).toBe('C');
        expect(columnIndexToLetters(26)).toBe('AA');
    });

    it('pdfLineGrouping: gutterSupport avoids infinite or multi-billion iteration hangs on Infinity and huge coordinates', () => {
        const infiniteAtoms: PdfLayoutAtom[] = [
            makePdfAtom({text: 'LeftColumn', x: 10, width: 40, baseline: 20, y: 10}),
            makePdfAtom({text: 'InfColumn', x: Number.POSITIVE_INFINITY, width: 40, baseline: 20, y: 10}),
            makePdfAtom({text: 'NeighborRow', x: 10, width: 100, baseline: 34, y: 24}),
        ];
        const infLines = pdfLayoutLines(infiniteAtoms, []);
        expect(infLines.length).toBeGreaterThan(0);

        const hugeSpanAtoms: PdfLayoutAtom[] = [
            makePdfAtom({text: 'LeftCol', x: 10, width: 40, baseline: 20, y: 10}),
            makePdfAtom({text: 'FarRightCol', x: 1e10, width: 40, baseline: 20, y: 10}),
            makePdfAtom({text: 'BelowLeft', x: 10, width: 40, baseline: 34, y: 24}),
            makePdfAtom({text: 'BelowRight', x: 1e10, width: 40, baseline: 34, y: 24}),
        ];
        const startedAt = Date.now();
        const hugeLines = pdfLayoutLines(hugeSpanAtoms, []);
        expect(Date.now() - startedAt).toBeLessThan(500);
        expect(hugeLines.length).toBeGreaterThan(0);

        // Extreme float64 ULP boundary: at 1e20, 1 ULP is 16384 so `x += stepX` would stall forever.
        const ulpAtoms: PdfLayoutAtom[] = [
            makePdfAtom({text: 'LeftCol', x: 1e20, width: 40, baseline: 20, y: 10}),
            makePdfAtom({text: 'RightCol', x: 1e20 + 16384, width: 40, baseline: 20, y: 10}),
            makePdfAtom({text: 'Row2Left', x: 1e20, width: 40, baseline: 34, y: 24}),
            makePdfAtom({text: 'Row2Right', x: 1e20 + 16384, width: 40, baseline: 34, y: 24}),
            makePdfAtom({text: 'Row3Left', x: 1e20, width: 40, baseline: 48, y: 38}),
            makePdfAtom({text: 'Row3Right', x: 1e20 + 16384, width: 40, baseline: 48, y: 38}),
        ];
        const ulpStartedAt = Date.now();
        const ulpLines = pdfLayoutLines(ulpAtoms, []);
        expect(Date.now() - ulpStartedAt).toBeLessThan(500);
        expect(ulpLines.length).toBeGreaterThan(0);
    });

    it('rtf: refuses Object.prototype property lookup on control words and codepage numbers', () => {
        const rtf = '{\\rtf1\\ansi\\ansicpg1252 \\constructor \\toString Hello\\tab World}';
        const text = parseRtfDocument(ENCODER.encode(rtf)).map((p) => p.text).join('\n');
        expect(text).toContain('Hello\tWorld');
        expect(text).not.toContain('function Object');
        expect(text).not.toContain('[native code]');

        const protoCodepageRtf = '{\\rtf1\\ansi\\ansicpg999999 \\valueOf Test}';
        const text2 = parseRtfDocument(ENCODER.encode(protoCodepageRtf)).map((p) => p.text).join('\n');
        expect(text2).toContain('Test');
        expect(text2).not.toContain('function Object');
    });

    it('formats/html: non-DOM entity decoder ignores Object.prototype keys like &constructor;', () => {
        const parsed = parseDocument('sample.html', '<p>&constructor; &toString; &amp; &nbsp;ok</p>');
        const text = parsed.segments.map((s) => s.source).join(' ');
        expect(text).toContain('&constructor;');
        expect(text).toContain('&toString;');
        expect(text).toContain('&');
        expect(text).not.toContain('function Object');
        expect(text).not.toContain('[native code]');
    });

    it('epubNavigation & epubPreviewAssets: rejects lone UTF-16 surrogates cleanly and guards prototype MIME extensions', async () => {
        expect(resolveEpubNavigationTarget('OEBPS/\uD800/nav.xhtml', 'chapter1.xhtml')).toBeUndefined();
        expect(readEpubNavigation('<!\uD800', 'xhtml')).toBeUndefined();
        expect(readEpubNavigation('<!\uD800', 'ncx')).toBeUndefined();
        expect(readEpubTocLevels('<!\uD800', 'xhtml')).toEqual([]);
        expect(readEpubTocLevels('<!\uD800', 'ncx')).toEqual([]);

        // Valid astral emoji surrogate pair remains accepted.
        const validXhtml = '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="c1.xhtml">🚀 Chapter 1</a></li></ol></nav></body></html>';
        const navEntries = readEpubNavigation(validXhtml, 'xhtml');
        expect(navEntries?.[0]?.text).toBe('🚀 Chapter 1');
        expect(readEpubTocLevels(validXhtml, 'xhtml')).toEqual([1]);

        // Image extension matching Object.prototype property must fall back to application/octet-stream.
        const zip = new JSZip();
        zip.file('OEBPS/pic.constructor', new Uint8Array([1, 2, 3, 4]));
        const epubBytes = await zip.generateAsync({type: 'uint8array'});
        const blobs: Blob[] = [];
        const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj) => {
            if (obj instanceof Blob) blobs.push(obj);
            return `blob:mock-${blobs.length}`;
        });
        const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
        try {
            const resolved = await resolveEpubChapterAssets(epubBytes, 'OEBPS/ch1.xhtml', '<img src="pic.constructor"/>');
            expect(blobs).toHaveLength(1);
            expect(blobs[0]!.type).toBe('application/octet-stream');
            resolved.revoke();
        } finally {
            createObjectUrlSpy.mockRestore();
            revokeSpy.mockRestore();
        }
    });

    it('safeXml: stores __proto__ as own attribute without prototype mutation and catches duplicate __proto__', () => {
        const root = parseSafeXml('<root __proto__="safe"/>');
        expect(Object.hasOwn(root.attributes, '__proto__')).toBe(true);
        expect(root.attributes['__proto__']).toBe('safe');
        expect(Object.getPrototypeOf(root.attributes)).toBe(Object.prototype);

        expect(() => parseSafeXml('<root __proto__="a" __proto__="b"/>')).toThrow(SafeXmlError);
        try {
            parseSafeXml('<root __proto__="a" __proto__="b"/>');
        } catch (error) {
            expect(error).toBeInstanceOf(SafeXmlError);
            expect((error as SafeXmlError).code).toBe('duplicate-attribute');
        }
    });

    it('preview: ignores prototype theme/font names and falls back cleanly on NaN/Infinity segmentRange', () => {
        const doc = parseDocument('note.txt', 'First paragraph.\n\nSecond paragraph.');
        const html = createDocumentPreviewHtml(doc, ['第一段', '第二段'], 'bilingual', {
            readingTheme: 'constructor' as never,
            fontFamily: 'toString' as never,
            segmentRange: {start: Number.NaN, end: 1},
        });
        expect(html).not.toContain('function Object');
        expect(html).not.toContain('[native code]');
        expect(html).toContain('First paragraph.');
        expect(html).toContain('Second paragraph.');

        const htmlInf = createDocumentPreviewHtml(doc, ['第一段', '第二段'], 'bilingual', {
            segmentRange: {start: 0, end: Number.POSITIVE_INFINITY},
        });
        expect(htmlInf).toContain('Second paragraph.');
    });

    it('credentialBinding: handles prototype keys in token, apiKeys, secret, and customHeaders during config import', () => {
        const current = new Config();
        const rawImport = {
            ...current,
            token: {constructor: 'tok-ctor', toString: 'tok-str'},
            apiKeys: {valueOf: ['k1', 'k2']},
            secret: {hasOwnProperty: 'sec-1'},
            customHeaders: {constructor: '{"X-Test":"1"}'},
            proxy: {openai: 'https://proxy.example.com', constructor: 123 as never},
        };
        expect(isConfigImportValid(rawImport)).toBe(true);
        expect(() => prepareConfigForImport(rawImport, current)).not.toThrow();

        const next = normalizeConfig({...current, proxy: {...current.proxy, openai: 'https://changed.example.com'}});
        const dropped = dropCredentialsForChangedDestinations(
            {
                privacyProtectionSecretTerms: [],
                schemaVersion: 1,
                token: {constructor: 'tok-ctor', openai: 'tok-openai'},
                apiKeys: {toString: ['k1']},
                secret: {valueOf: 'sec'},
                customHeaders: {hasOwnProperty: '{"A":"1"}'},
                ak: '',
                sk: '',
                appid: '',
                key: '',
                youdaoAppKey: '',
                youdaoAppSecret: '',
                tencentSecretId: '',
                tencentSecretKey: '',
                extra: {},
            },
            current,
            next,
        );
        expect(dropped.token.constructor).toBe('tok-ctor');
        expect(dropped.token.openai).toBeUndefined();
    });

    it('browserSyncCodec: safely rejects null/non-object payloads and inherited manifest/chunk properties', async () => {
        expect(await decodeBrowserSyncPayload(null as never)).toBeNull();
        expect(await decodeBrowserSyncPayload(undefined as never)).toBeNull();
        expect(await decodeBrowserSyncPayload('not-an-object' as never)).toBeNull();
        expect(await decodeBrowserSyncPayload([] as never)).toBeNull();

        const encoded = await encodeBrowserSyncPayload('{"hello":"world"}', {
            revision: 'rev-1',
            modifiedTime: '2026-12-24T00:00:00.000Z',
            compressionStream: null,
        });
        const inheritedManifest = Object.create({[BROWSER_SYNC_MANIFEST_KEY]: encoded.items[BROWSER_SYNC_MANIFEST_KEY]});
        expect(await decodeBrowserSyncPayload(inheritedManifest)).toBeNull();

        const inheritedChunk = Object.create({'fluentreadSync:c:0': encoded.items['fluentreadSync:c:0']});
        inheritedChunk[BROWSER_SYNC_MANIFEST_KEY] = encoded.items[BROWSER_SYNC_MANIFEST_KEY];
        await expect(decodeBrowserSyncPayload(inheritedChunk)).rejects.toMatchObject({
            code: 'corrupt',
        });
        await expect(decodeBrowserSyncPayload(inheritedChunk)).rejects.toBeInstanceOf(BrowserSyncCodecError);
    });

    it('aiSse: isolates TextDecoder state across streams and aborts stalled streams cleanly even when cancel rejects', async () => {
        // Stream 1 fails mid-UTF-8 multibyte sequence.
        const brokenStream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array([0xe4, 0xbd]));
                controller.error(new Error('network reset'));
            },
        });
        await expect(readSseEvents(
            new Response(brokenStream),
            new AbortController().signal,
            () => undefined,
        )).rejects.toThrow('network reset');

        // Stream 2 must not receive a stray U+FFFD prefix that breaks "data:".
        const healthyStream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(ENCODER.encode('data: {"ok":1}\n\n'));
                controller.close();
            },
        });
        const events: string[] = [];
        await readSseEvents(
            new Response(healthyStream),
            new AbortController().signal,
            (payload) => events.push(payload),
        );
        expect(events).toEqual(['{"ok":1}']);

        // Stalled stream must reject promptly when aborted mid-read.
        const stallCtrl = new AbortController();
        const stalledStream = new ReadableStream<Uint8Array>({
            start() {
                // Intentionally never enqueues or closes until cancelled.
            },
        });
        const readPromise = readSseEvents(new Response(stalledStream), stallCtrl.signal, () => undefined);
        queueMicrotask(() => stallCtrl.abort());
        await expect(readPromise).rejects.toMatchObject({name: 'AbortError'});

        // Stalled stream whose cancel() rejects on abort must still reject cleanly with AbortError.
        const rejectCancelCtrl = new AbortController();
        let resolveRead!: (value: ReadableStreamReadResult<Uint8Array>) => void;
        const releaseLock = vi.fn();
        const fakeReader = {
            read: vi.fn(() => new Promise<ReadableStreamReadResult<Uint8Array>>((resolve) => {
                resolveRead = resolve;
            })),
            cancel: vi.fn(() => {
                resolveRead({done: true, value: undefined});
                return Promise.reject(new Error('cancel failed'));
            }),
            releaseLock,
        };
        const fakeResp = {body: {getReader: () => fakeReader}} as unknown as Response;
        const p2 = readSseEvents(fakeResp, rejectCancelCtrl.signal, () => undefined);
        queueMicrotask(() => rejectCancelCtrl.abort());
        await expect(p2).rejects.toMatchObject({name: 'AbortError'});
        expect(releaseLock).toHaveBeenCalledOnce();
    });

    it('openai-response-text: ignores null, primitive, and non-array malformed message contents', () => {
        expect(readOpenAICompatibleText(null)).toBe('');
        expect(readOpenAICompatibleText(undefined)).toBe('');
        expect(readOpenAICompatibleText({unexpected: true} as never)).toBe('');
        expect(readOpenAICompatibleText(42 as never)).toBe('');
        expect(readOpenAICompatibleText([
            null as never,
            undefined as never,
            'raw' as never,
            {type: 'thinking', text: 'hidden'},
            {type: 'text', text: 123},
            {type: 'text', text: 'visible'},
        ])).toBe('visible');
    });

    it('apiKeyRotation: redacts lone-surrogate keys without URIError and handles prototype service names in scopeFor', async () => {
        const redacted = redactApiKeyError(
            new Error('upstream failed for sk-\uD800bad and sk-😀 and sk-%F0%9F%98%80'),
            ['sk-\uD800bad', 'sk-😀'],
        );
        expect(redacted.message).not.toContain('sk-\uD800bad');
        expect(redacted.message).not.toContain('sk-😀');
        expect(redacted.message).not.toContain('sk-%F0%9F%98%80');
        expect(redacted.message).toContain('[已隐藏的密钥]');

        const cfg = {
            token: {constructor: 'key-1'},
            apiKeys: {constructor: ['key-1', 'key-2']},
            proxy: {},
        };
        const result = await runWithApiKeyRotation(cfg, 'constructor', async (selected) => selected.token.constructor);
        expect(result).toBe('key-1');
    });

    it('deltaPatch: canonicalizeJsonValue rejects circular references with TypeError while allowing shared DAG nodes', () => {
        const circularObj: Record<string, unknown> = {a: 1};
        circularObj.self = circularObj;
        expect(() => canonicalizeJsonValue(circularObj)).toThrow(TypeError);

        const circularArr: unknown[] = [1];
        circularArr.push(circularArr);
        expect(() => canonicalizeJsonValue(circularArr)).toThrow(TypeError);

        const shared = {b: 2, a: 1};
        expect(canonicalizeJsonValue({y: shared, x: shared})).toBe('{"x":{"a":1,"b":2},"y":{"a":1,"b":2}}');
    });
});

describe('Deterministic bounded fuzzing across all five high-risk attack surfaces', () => {
    it('Surface 1: Document, binary office, XML, EPUB, archive, and PDF parsers survive 160 seeded mutations', () => {
        const rng = mulberry32(0x20261224);
        const formats = ['a.txt', 'a.md', 'a.html', 'a.srt', 'a.vtt', 'a.ass', 'a.lrc', 'a.json', 'a.csv', 'a.tsv', 'a.tex'] as const;

        for (let i = 0; i < 160; i += 1) {
            const bytes = randomBytes(rng, 256);
            sniffOfficeContainer(bytes);
            extractHtmlFromMhtml(bytes);
            try {
                const cfb = parseOle2Cfb(bytes);
                extractLegacyDocSectionsFromCfb(cfb);
                extractLegacyPptSlidesFromCfb(cfb);
                extractLegacyXlsSheetsFromCfb(cfb);
            } catch {
                // Expected structured LegacyOfficeError on malformed binaries.
            }
            try {
                parseRtfDocument(bytes);
            } catch {
                // Expected structured error on non-RTF bytes.
            }

            const text = randomString(rng, 180);
            const fileName = formats[i % formats.length]!;
            let parsed;
            try {
                parsed = parseDocument(fileName, text);
            } catch (error) {
                expect(['a.json', 'a.csv', 'a.tsv']).toContain(fileName);
                expect(error).toBeInstanceOf(Error);
                expect(error).not.toBeInstanceOf(TypeError);
                expect(error).not.toBeInstanceOf(RangeError);
                expect(error).not.toBeInstanceOf(URIError);
                continue;
            }
            const translations = parsed.segments.map((_, idx) => `T${idx}`);
            const rendered = renderDocument(parsed, translations, i % 2 === 0 ? 'bilingual' : 'translated');
            expect(typeof rendered).toBe('string');

            if (i % 4 === 0 && (parsed.format === 'txt' || parsed.format === 'markdown' || parsed.format === 'html' || parsed.format === 'tex')) {
                const preview = createDocumentPreviewHtml(parsed, translations, 'bilingual', {
                    readingTheme: pick(rng, ['auto', 'light', 'dark', 'constructor' as never]),
                    fontFamily: pick(rng, ['sans', 'serif', 'toString' as never]),
                    segmentRange: rng() < 0.5 ? {start: pick(rng, [0, -1, Number.NaN, 5]), end: pick(rng, [1, Number.NaN, Infinity, 10])} : undefined,
                });
                expect(preview).not.toContain('function Object');
            }

            try {
                parseSafeXml(text);
            } catch (error) {
                expect(error).toBeInstanceOf(SafeXmlError);
            }

            parseEpubCfi(text);
            readEpubNavigation(text, i % 2 === 0 ? 'xhtml' : 'ncx');
            readEpubTocLevels(text, i % 2 === 0 ? 'xhtml' : 'ncx');
            resolveEpubNavigationTarget(text, randomString(rng, 40));
            expect(typeof stripActiveArchiveHtml(text)).toBe('string');
            expect(typeof columnIndexToLetters(pick(rng, [0, 1, 26, -1, Number.NaN, Infinity, -Infinity, 702]))).toBe('string');
        }

        // Bounded PDF layout fuzzing (including non-finite and extreme coordinates).
        for (let i = 0; i < 40; i += 1) {
            const atomCount = 1 + Math.floor(rng() * 8);
            const atoms: PdfLayoutAtom[] = [];
            for (let j = 0; j < atomCount; j += 1) {
                atoms.push(makePdfAtom({
                    text: randomString(rng, 12) || 'x',
                    x: pick(rng, [0, 10, 80, 200, 1e9, -50, Number.POSITIVE_INFINITY]),
                    y: pick(rng, [10, 24, 38, 100]),
                    width: pick(rng, [0, 5, 40, 120]),
                    height: pick(rng, [8, 12, 20]),
                    baseline: pick(rng, [20, 34, 48, 110]),
                    fontSize: pick(rng, [6, 10, 14, 24]),
                }));
            }
            const lines = pdfLayoutLines(atoms, []);
            expect(Array.isArray(lines)).toBe(true);
            const layout = analyzePdfPageLayout({atoms, graphics: [], width: 612, height: 792});
            expect(Array.isArray(layout.blocks)).toBe(true);
        }
    });

    it('Surface 2: Webpage DOM extraction, markup alignment, slot/inline-code protocols, and orphan restore survive 120 seeded mutations', () => {
        const rng = mulberry32(0x5eed0002);
        const snippets = [
            '<p>Hello <b>world</b> and <code>foo()</code>!</p>',
            '<div><span>One</span><br/><span>Two &amp; Three</span></div>',
            '<article><p class="fluent-read-bilingual">Src<span class="fluent-read-bilingual-content" data-fr-translation-owned="true">译文</span></p></article>',
            '<section><p>Text with <a href="https://example.com">link <em>nested</em></a> end.</p></section>',
        ];

        for (let i = 0; i < 120; i += 1) {
            const html = `<!doctype html><html><body>${pick(rng, snippets)}${randomString(rng, 40)}</body></html>`;
            const {document} = parseHTML(html);
            const target = document.body.firstElementChild as HTMLElement | null;
            if (target) {
                const snapshot = createTranslationSourceSnapshot(target, () => false);
                if (snapshot) {
                    const slotTexts = snapshot.slots.map((slot) => slot.source);
                    const packet = serializeTranslationSlots(slotTexts);
                    const parsed = parseTranslationSlots(packet, packet.payload);
                    expect(parsed).toEqual(slotTexts);
                    applyTranslationsToSnapshot(snapshot, slotTexts.map((s) => `译:${s}`));
                }

                const encoded = encodeInlineMarkup(target);
                const clone = target.cloneNode(true) as Element;
                projectMarkupToClone(clone, encoded, randomString(rng, 60));

                normalizeOrphanedTranslationArtifacts(document.body);
                clearOrphanedTranslationArtifacts(document.body);
                matchBilingualRemountOwners(
                    [{
                        type: 'childList',
                        target: document.body,
                        addedNodes: document.body.childNodes,
                        removedNodes: [] as unknown as NodeList,
                    } as unknown as MutationRecord],
                    () => [],
                );
            }

            const rawA = randomString(rng, 80);
            const rawB = randomString(rng, 80);
            protectDocumentMathText(rawA, [], []);
            normalizeDocumentInlineMarkers(rawA);
            alignBilingualSentences(rawA, rawB);
            isLikelyUntranslatedResponse(rawA, rawB, 'zh-Hans');
            isClearlyWrongLanguageResponse(rawA, rawB, 'zh-Hans');
            const inlinePlan = parseInlineCodeSource(rawA);
            if (inlinePlan) {
                decodeInlineCodeTranslation(inlinePlan, rawB, 'zh-Hans');
            }
            try {
                validateNativeBatchResults([rawA], i % 2 === 0 ? [rawB] : (null as never));
            } catch {
                // Expected NativeBatchResponseError on invalid response shape.
            }
        }
    });

    it('Surface 3: Site rules, URL/domain matching, site adaptation schema/compiler, privacy, and language detection survive 150 seeded mutations', () => {
        const rng = mulberry32(0x5eed0003);
        const privacyDetector = createPrivacyDetector({
            enabled: true,
            mode: 'mask',
            categories: ['email', 'phone', 'identity', 'payment', 'secret', 'network'],
        }, ['secret-token']);

        for (let i = 0; i < 150; i += 1) {
            const raw = randomString(rng, 100);
            const domains = normalizeSiteDomains([raw, 'example.com', 'https://sub.example.org/path', null, 42]);
            const matcher = createSiteRuleMatcher({
                on: true,
                autoTranslate: true,
                alwaysTranslateDomains: domains,
                disabledExtensionDomains: [],
                informationHighlightEnabledDomains: domains,
            });
            matcher.shouldAutoTranslate(`https://example.com/${encodeURIComponent(raw.replace(/[\uD800-\uDFFF]/g, ''))}`);

            readArxivPaperUrl(raw);
            normalizeSelectorPatch({content: [raw], protect: [randomString(rng, 30)]});
            const parsedPack = parseSiteRulePack({
                format: 'fluentread-site-rules',
                version: 1,
                revision: i + 1,
                profiles: [],
                rules: [],
                extra: raw,
            });
            if (parsedPack.ok) {
                compileSiteRulePack(parsedPack.pack);
            }
            parseSiteRuleDiffPatch({format: raw, fromRevision: i, toRevision: i + 1});
            expect(typeof canonicalizeJsonValue({z: raw, a: [i, undefined, null, true]})).toBe('string');

            expect(Array.isArray(privacyDetector(raw))).toBe(true);
            expect(typeof identifyTextLanguage(raw).status).toBe('string');
        }
    });

    it('Surface 4: Config import/normalize/diff, custom headers/body, browserSyncCodec, and messaging survive 150 seeded mutations', async () => {
        const rng = mulberry32(0x5eed0004);
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const baseConfig = new Config();

        try {
            for (let i = 0; i < 150; i += 1) {
                const key = pick(rng, ['openai', 'constructor', 'toString', '__proto__', 'custom', 'deepl']);
                const rawStr = randomString(rng, 80);
                const candidate: Record<string, unknown> = {
                    ...baseConfig,
                    service: key,
                    to: pick(rng, ['zh-Hans', 'en', rawStr]),
                    token: {[key]: rawStr},
                    proxy: {[key]: rawStr},
                };
                const normalized = normalizeConfig(candidate);
                expect(normalized).toBeDefined();

                if (isConfigImportValid(candidate)) {
                    expect(() => prepareConfigForImport(candidate, baseConfig)).not.toThrow();
                }

                const diff = buildConfigDiff(baseConfig, candidate);
                expect(Array.isArray(diff.groups)).toBe(true);

                parseCustomHeaders(rawStr);
                mergeCustomBody({model: 'gpt-4o-mini'}, rawStr);
                try {
                    parseReadingAnnotationResponse(i % 2 === 0 ? {ok: true, result: null} : {bad: rawStr});
                } catch (error) {
                    expect(error).toBeInstanceOf(TypeError);
                }

                try {
                    await decodeBrowserSyncPayload(
                        i % 3 === 0 ? (null as never) : {[BROWSER_SYNC_MANIFEST_KEY]: rawStr},
                    );
                } catch (error) {
                    expect(error).toBeInstanceOf(BrowserSyncCodecError);
                }
            }
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('Surface 5: SSE streaming, response extraction, compactBatch, API key pool/redaction, and WebDAV XML survive 120 seeded mutations', async () => {
        const rng = mulberry32(0x5eed0005);
        const pool = createApiKeyPool(['k1', 'k2', 'k3']);

        for (let i = 0; i < 120; i += 1) {
            const chunk = randomString(rng, 100);
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(ENCODER.encode(`data: ${chunk}\n\n`));
                    controller.close();
                },
            });
            await readSseEvents(new Response(stream), new AbortController().signal, () => undefined);

            expect(typeof readOpenAICompatibleText(
                i % 3 === 0 ? chunk : (i % 3 === 1 ? [null as never, {type: 'text', text: chunk}] : ({bad: chunk} as never)),
            )).toBe('string');

            try {
                parseCompactBatch(chunk, 2);
            } catch {
                // Expected COMPACT_BATCH_RESPONSE_INVALID on malformed JSON.
            }
            const jsonlParser = createIncrementalJsonlSegmentParser(2);
            jsonlParser.push(chunk);
            try {
                jsonlParser.finish();
            } catch (error) {
                expect((error as {code?: string}).code).toBe('COMPACT_BATCH_RESPONSE_INVALID');
            }

            const redacted = redactApiKeyError(new Error(chunk), [chunk.slice(0, 12)]);
            expect(redacted).toBeInstanceOf(Error);

            classifyApiKeyFailure({
                kind: pick(rng, ['transient', 'network', 'server', 'auth', 'quota', 'rate-limit', 'config', 'cancelled']),
                statusCode: pick(rng, [200, 401, 403, 408, 429, 500, 503]),
                code: chunk.slice(0, 20),
                message: chunk,
            });
            const lease = pool.lease([], 1_000 + i * 10);
            if (i % 2 === 0) pool.reportSuccess(lease, 1_005 + i * 10);
            else pool.reportFailure(lease, 'transient', 1_005 + i * 10, 50);

            parseWebDavProperties(chunk, 'https://dav.example.com/root/file.json');
        }
    });
});
