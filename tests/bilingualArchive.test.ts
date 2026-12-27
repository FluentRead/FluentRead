/**
 * @file tests/bilingualArchive.test.ts
 * 文件职责：验证 Clean-Room 零脚本双语单文件 HTML 归档器、防 `</script>` 注入清单序列化、后台公网 SSRF 拦截抓图与文档无损回导闭环。
 * 主要内容：覆盖 `manifest.ts` 的 URL 脱敏、`<`/`>`/`\u2028`/`\u2029` 转义与全分支 schema 校验；覆盖 `bilingualHtmlArchiver.ts` 宿主脚本/事件/伪协议剥离、纯 CSS 三态切换、暗色/打印规则与导出-回导无损还原；覆盖 `assetFetcher.ts` 的私网/回环/IPv6/重定向/凭据/超单资源 2MiB/超总预算 15MiB/超时/错误分支；覆盖 `documentArchive.ts` 与八语言 `bilingualArchiveMessages` 一致性。
 * 模块边界：所有网络请求均通过依赖注入模拟，不触发真实外网或文件系统写入。
 */
import {describe, expect, it, vi} from 'vitest';
import {
    BILINGUAL_ARCHIVE_MANIFEST_MIME,
    BILINGUAL_ARCHIVE_MANIFEST_VERSION,
    DEFAULT_BILINGUAL_ARCHIVE_BUDGET,
    parseArchiveManifestJson,
    sanitizeArchiveSourceUrl,
    serializeArchiveManifestJson,
    type BilingualArchiveManifestV1,
} from '@/src/core/archive/manifest';
import {
    buildBilingualArchiveBytes,
    buildBilingualArchiveHtml,
    buildZeroScriptArchiveCss,
    parseBilingualArchiveHtml,
    stripActiveArchiveHtml,
} from '@/src/core/archive/bilingualHtmlArchiver';
import {fetchArchiveAssets, validateArchiveAssetUrl} from '@/src/features/bilingual-archive/background/assetFetcher';
import {
    exportDocumentBilingualArchive,
    restoreDocumentFromBilingualArchive,
} from '@/src/features/bilingual-archive/services/documentArchive';
import {bilingualArchiveChineseMessages, bilingualArchiveMessages} from '@/src/core/i18n/messages/bilingualArchive';
import {UI_LANGUAGE_OPTIONS} from '@/src/core/i18n/language';
import type {ParsedDocument} from '@/src/features/document-translation/core/document';

function sampleManifest(overrides: Partial<BilingualArchiveManifestV1> = {}): BilingualArchiveManifestV1 {
    return {
        schemaVersion: 1,
        generator: 'FluentRead',
        generatorVersion: '0.0.44',
        capturedAt: '2026-12-05T08:00:00.000Z',
        sourceUrl: 'https://example.org/paper?id=42',
        title: 'Test Paper </script><script>alert(1)</script>',
        sourceKind: 'web-page',
        sourceLanguage: 'en',
        targetLanguage: 'zh-CN',
        defaultView: 'bilingual',
        includeAppendix: true,
        segments: [
            {id: 0, source: 'Hello world', translation: '你好世界', role: 'heading', headingLevel: 1, cfi: 'epubcfi(/6/2!/4/2)', pageNumber: 1},
            {id: 1, source: 'Second paragraph', role: 'paragraph'},
        ],
        highlights: [
            {
                id: 'h1',
                kind: 'annotation',
                quote: 'Hello </script> \u2028\u2029 <!--',
                translation: '你好',
                note: 'Important note',
                color: 'pink',
                locator: {page: 1, cfi: 'epubcfi(/6/2!/4/2)', cssAnchorHint: '#s0'},
            },
        ],
        personalCorrectionCount: 2,
        skippedAssetList: [{url: 'http://127.0.0.1/secret.png', reason: 'ssrf-blocked'}],
        stats: {inlinedAssets: 1, skippedAssets: 1, totalBytes: 1024, truncated: false},
        ...overrides,
    };
}

describe('bilingual archive manifest security & validation', () => {
    it('sanitizes source URLs by removing credentials and sensitive query parameters', () => {
        expect(sanitizeArchiveSourceUrl('https://user:pass@example.com/a?id=1&token=abc&API_KEY=xyz&sig=9#sec'))
            .toBe('https://example.com/a?id=1#sec');
        expect(sanitizeArchiveSourceUrl('http://example.com/doc')).toBe('http://example.com/doc');
        expect(sanitizeArchiveSourceUrl('javascript:alert(1)')).toBeUndefined();
        expect(sanitizeArchiveSourceUrl('file:///etc/passwd')).toBeUndefined();
        expect(sanitizeArchiveSourceUrl('not a url')).toBeUndefined();
        expect(sanitizeArchiveSourceUrl('   ')).toBeUndefined();
        expect(sanitizeArchiveSourceUrl(null)).toBeUndefined();
    });

    it('escapes <, >, U+2028, and U+2029 to prevent </script> breakout injection', () => {
        const manifest = sampleManifest();
        const serialized = serializeArchiveManifestJson(manifest);
        expect(serialized).not.toContain('</script>');
        expect(serialized).not.toContain('<');
        expect(serialized).not.toContain('>');
        expect(serialized).not.toContain('\u2028');
        expect(serialized).not.toContain('\u2029');
        expect(serialized).toContain('\\u003c/script\\u003e');
        expect(serialized).toContain('\\u2028');
        expect(serialized).toContain('\\u2029');
        expect(parseArchiveManifestJson(serialized)).toEqual(manifest);
        expect(BILINGUAL_ARCHIVE_MANIFEST_VERSION).toBe(1);
    });

    it('rejects malformed or tampered manifest payloads across all schema fields', () => {
        const base = sampleManifest();
        const invalidCases: unknown[] = [
            null,
            [],
            {...base, schemaVersion: 2},
            {...base, generator: 'Other'},
            {...base, generatorVersion: ''},
            {...base, capturedAt: ''},
            {...base, title: 123},
            {...base, sourceKind: 'unknown'},
            {...base, sourceLanguage: 1},
            {...base, defaultView: 'invalid'},
            {...base, includeAppendix: 'yes'},
            {...base, personalCorrectionCount: -1},
            {...base, segments: 'bad'},
            {...base, stats: null},
            {...base, stats: {inlinedAssets: -1, skippedAssets: 0, totalBytes: 0, truncated: false}},
            {...base, stats: {inlinedAssets: 0, skippedAssets: 0, totalBytes: 0, truncated: 'no'}},
            {...base, sourceUrl: 'javascript:alert(1)'},
            {...base, segments: [null]},
            {...base, segments: [{id: -1, source: 'a'}]},
            {...base, segments: [{id: 0, source: 1}]},
            {...base, segments: [{id: 0, source: 'a', translation: 1}]},
            {...base, segments: [{id: 0, source: 'a', role: 'invalid'}]},
            {...base, segments: [{id: 0, source: 'a', headingLevel: 9}]},
            {...base, segments: [{id: 0, source: 'a', cfi: 1}]},
            {...base, segments: [{id: 0, source: 'a', pageNumber: 0}]},
            {...base, highlights: [null]},
            {...base, highlights: [{id: '', kind: 'annotation', quote: 'q'}]},
            {...base, highlights: [{id: 'h', kind: 'bad', quote: 'q'}]},
            {...base, highlights: [{id: 'h', kind: 'annotation', quote: 1}]},
            {...base, highlights: [{id: 'h', kind: 'annotation', quote: 'q', translation: 1}]},
            {...base, highlights: [{id: 'h', kind: 'annotation', quote: 'q', note: 1}]},
            {...base, highlights: [{id: 'h', kind: 'annotation', quote: 'q', color: 1}]},
            {...base, highlights: [{id: 'h', kind: 'annotation', quote: 'q', locator: 'bad'}]},
            {...base, highlights: [{id: 'h', kind: 'annotation', quote: 'q', locator: {page: 0}}]},
            {...base, highlights: [{id: 'h', kind: 'annotation', quote: 'q', locator: {cfi: 1}}]},
            {...base, highlights: [{id: 'h', kind: 'annotation', quote: 'q', locator: {cssAnchorHint: 1}}]},
            {...base, skippedAssetList: [null]},
            {...base, skippedAssetList: [{url: 1, reason: 'timeout'}]},
            {...base, skippedAssetList: [{url: 'https://a.com', reason: 'unknown-reason'}]},
        ];
        for (const payload of invalidCases) {
            expect(parseArchiveManifestJson(JSON.stringify(payload))).toBeNull();
        }
        expect(parseArchiveManifestJson('')).toBeNull();
        expect(parseArchiveManifestJson('{invalid')).toBeNull();
        // Optional fields omitted are accepted cleanly.
        const minimal = sampleManifest({
            sourceUrl: undefined,
            highlights: [
                {id: 'h2', kind: 'vocabulary', quote: 'term'},
                {id: 'h3', kind: 'information', quote: 'empty-loc', locator: {}},
            ],
            skippedAssetList: [],
        });
        expect(parseArchiveManifestJson(JSON.stringify(minimal))).toEqual(minimal);
    });
});

describe('clean-room zero-script bilingual HTML archiver', () => {
    it('strips host scripts, iframes, event handlers, refresh metas, and dangerous URLs', () => {
        const dirty = '<?xml version="1.0"?><!doctype html><base href="https://evil.test"><meta http-equiv="refresh" content="0;url=evil"><script>alert(1)</script><script src="x.js"/><iframe src="evil"></iframe><p onclick="evil()" onmouseover=bad()>Safe <a href="javascript:alert(1)">Link</a><img src=\'data:text/html,<script>\'></p>';
        const clean = stripActiveArchiveHtml(dirty);
        expect(clean).not.toMatch(/<script/iu);
        expect(clean).not.toMatch(/<iframe/iu);
        expect(clean).not.toMatch(/<base/iu);
        expect(clean).not.toMatch(/onclick|onmouseover/iu);
        expect(clean).not.toMatch(/javascript:|data:text\/html/iu);
        expect(clean).toContain('Safe');
    });

    it('builds script-free single-file HTML with CSS 3-way toggle, dark/print CSS, and lossless round-trip', () => {
        const css = buildZeroScriptArchiveCss();
        expect(css).toContain('#fr-mode-bilingual:checked');
        expect(css).toContain('#fr-mode-source:checked');
        expect(css).toContain('#fr-mode-translated:checked');
        expect(css).toContain('@media (prefers-color-scheme: dark)');
        expect(css).toContain('@media print');
        expect(css).toContain('flex-wrap: nowrap;');
        expect(css).toContain('text-overflow: ellipsis; white-space: nowrap;');
        expect(css).toContain('flex-shrink: 0;');
        expect(css).toContain('@page { margin: 16mm 14mm; }');

        const built = buildBilingualArchiveHtml({
            title: 'Attention </script> Paper.pdf',
            sourceUrl: 'https://arxiv.org/html/1706.03762?token=secret',
            sourceKind: 'arxiv-html',
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            generatorVersion: '0.0.44',
            capturedAt: '2026-12-05T08:00:00.000Z',
            defaultView: 'source',
            segments: [
                {id: 0, source: 'Attention Is All You Need', translation: '注意力就是你所需要的', role: 'heading', headingLevel: 1},
                {id: 1, source: 'Line 1\nLine 2', translation: '第一行\n第二行', role: 'quote', cfi: 'epubcfi(/6/2!/4/4)', pageNumber: 2},
                {id: 2, source: 'Untranslated line'},
            ],
            highlights: [
                {id: 'a1', kind: 'annotation', quote: 'Attention </script>', translation: '注意力', note: 'Key insight'},
                {id: 'a2', kind: 'vocabulary', quote: 'Transformer'},
            ],
            skippedAssets: [{url: 'http://127.0.0.1/img.png', reason: 'ssrf-blocked'}],
            truncated: true,
        });

        expect(built.fileName).toBe('Attention-script-Paper-bilingual-archive.html');
        expect(built.html).toContain("script-src 'none'");
        expect(built.html).toContain(`type="${BILINGUAL_ARCHIVE_MANIFEST_MIME}"`);
        expect(built.html).toContain('id="fr-mode-source" checked');
        expect(built.html).not.toContain('token=secret');
        // 仅允许 1 个非可执行 manifest script 标签，不含任何宿主脚本。
        expect(built.html.match(/<script\b/giu)).toHaveLength(1);
        expect(built.bytes.byteLength).toBe(built.manifest.stats.totalBytes);

        const parsed = parseBilingualArchiveHtml(built.html);
        expect(parsed).not.toBeNull();
        expect(parsed!.manifest.title).toBe('Attention </script> Paper.pdf');
        expect(parsed!.manifest.sourceUrl).toBe('https://arxiv.org/html/1706.03762');
        expect(parsed!.segments).toHaveLength(3);
        expect(parsed!.translations).toEqual(['注意力就是你所需要的', '第一行\n第二行', '']);
        expect(parsed!.highlights).toHaveLength(2);

        // 自定义 bodyHtml 路径、translated 默认视图、空白/符号标题回退、无 headingLevel 标题、空附录与空 targetLanguage。
        const customBody = buildBilingualArchiveHtml({
            title: '   ',
            sourceKind: 'web-page',
            sourceLanguage: 'en',
            targetLanguage: '',
            generatorVersion: '0.0.44',
            defaultView: 'translated',
            includeAppendix: true,
            segments: [],
            bodyHtml: '<div>Hello<script>bad()</script></div>',
        });
        expect(customBody.fileName).toBe('FluentRead-Bilingual-Archive-bilingual-archive.html');
        expect(customBody.html).toContain('lang="zh-CN"');
        expect(customBody.html).toContain('id="fr-mode-translated" checked');
        expect(customBody.html).not.toContain('bad()');
        expect(customBody.html).not.toContain('class="fr-appendix"');

        const symbolTitle = buildBilingualArchiveHtml({
            title: ':::.pdf',
            sourceKind: 'document',
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            generatorVersion: '0.0.44',
            segments: [{id: 0, source: 'Default H2', role: 'heading'}],
        });
        expect(symbolTitle.fileName).toBe('fluentread-snapshot-bilingual-archive.html');
        expect(symbolTitle.html).toContain('<h2 class="fr-source">Default H2</h2>');

        // 空/非归档 HTML 与损坏清单回退 null。
        expect(parseBilingualArchiveHtml('<html><body>plain</body></html>')).toBeNull();
        expect(parseBilingualArchiveHtml(`<html><script type="${BILINGUAL_ARCHIVE_MANIFEST_MIME}">{broken</script></html>`)).toBeNull();
        expect(parseBilingualArchiveHtml(`${BILINGUAL_ARCHIVE_MANIFEST_MIME} without tag`)).toBeNull();
    });

    it('encodes bilingual HTML archives in a single UTF-8 pass across 1/2/3/4-byte and lone-surrogate sequences', () => {
        const encodeLengths: number[] = [];
        const originalEncode = TextEncoder.prototype.encode;
        const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function (this: TextEncoder, input?: string) {
            encodeLengths.push((input ?? '').length);
            return originalEncode.call(this, input);
        });
        try {
            const built = buildBilingualArchiveHtml({
                title: 'Café 🚀 中文 & <test> "q" \'s\'',
                sourceKind: 'web-page',
                sourceLanguage: 'en',
                targetLanguage: 'zh-CN',
                generatorVersion: '0.0.44',
                segments: [
                    {id: 0, source: 'Café résumé 🚀 \ud800x', translation: '咖啡摘要 🚀 \ud800y'},
                ],
            });
            const totalEncodedChars = encodeLengths.reduce((sum, n) => sum + n, 0);
            // 总计只编码约 1 份文档长度（远小于旧实现的 2 份整文编码）。
            expect(totalEncodedChars).toBeLessThan(Math.ceil(built.html.length * 1.1));
            expect(built.bytes.byteLength).toBe(built.manifest.stats.totalBytes);
            expect(Array.from(built.bytes)).toEqual(Array.from(originalEncode.call(new TextEncoder(), built.html)));
            const parsed = parseBilingualArchiveHtml(built.html);
            expect(parsed).not.toBeNull();
            expect(parsed!.manifest.stats.totalBytes).toBe(built.bytes.byteLength);

            // buildBilingualArchiveBytes skips constructing the unused html string and produces identical bytes/manifest.
            const bytesOnly = buildBilingualArchiveBytes({
                title: 'Café 🚀 中文 & <test> "q" \'s\'',
                sourceKind: 'web-page',
                sourceLanguage: 'en',
                targetLanguage: 'zh-CN',
                generatorVersion: '0.0.44',
                capturedAt: built.manifest.capturedAt,
                segments: [
                    {id: 0, source: 'Café résumé 🚀 \ud800x', translation: '咖啡摘要 🚀 \ud800y'},
                ],
            });
            expect('html' in bytesOnly).toBe(false);
            expect(bytesOnly.manifest.stats.totalBytes).toBe(built.bytes.byteLength);
            expect(Array.from(bytesOnly.bytes)).toEqual(Array.from(built.bytes));
            expect(bytesOnly.fileName).toBe(built.fileName);

            // Cross a power-of-10 digit boundary (9999 -> 10001) so the totalBytes fixed-point loop iterates.
            const baseInput = {
                title: 'Carry',
                sourceKind: 'document' as const,
                sourceLanguage: 'en',
                targetLanguage: 'zh-CN',
                generatorVersion: '0.0.44',
                capturedAt: '2026-12-05T08:00:00.000Z',
                segments: [],
            };
            const baseLen = buildBilingualArchiveHtml({...baseInput, bodyHtml: ''}).bytes.byteLength;
            let carryHit = false;
            for (let pad = 9994 - baseLen; pad <= 10_005 - baseLen; pad += 1) {
                const candidate = buildBilingualArchiveHtml({...baseInput, bodyHtml: 'x'.repeat(pad)});
                const check = parseBilingualArchiveHtml(candidate.html)!;
                expect(check.manifest.stats.totalBytes).toBe(candidate.bytes.byteLength);
                if (candidate.bytes.byteLength >= 9999 && candidate.bytes.byteLength <= 10_005) carryHit = true;
            }
            expect(carryHit).toBe(true);
        } finally {
            encodeSpy.mockRestore();
        }
    });
});

describe('SSRF-safe background archive assetFetcher', () => {
    it('blocks private IPv4/IPv6, loopback, non-http schemes, and credentials in URLs', () => {
        expect(validateArchiveAssetUrl('')).toEqual({ok: false, reason: 'invalid-url'});
        expect(validateArchiveAssetUrl('not-a-url')).toEqual({ok: false, reason: 'invalid-url'});
        expect(validateArchiveAssetUrl('file:///etc/hosts')).toEqual({ok: false, reason: 'blocked-scheme'});
        expect(validateArchiveAssetUrl('chrome-extension://abc/x.png')).toEqual({ok: false, reason: 'blocked-scheme'});
        expect(validateArchiveAssetUrl('https://user:pass@cdn.example.com/a.png')).toEqual({ok: false, reason: 'credentials-in-url'});
        for (const ssrfUrl of [
            'http://127.0.0.1:18745/health',
            'http://localhost/admin',
            'http://169.254.169.254/latest/meta-data/',
            'http://10.0.0.1/internal.png',
            'http://172.16.0.5/internal.png',
            'http://192.168.1.1/router.png',
            'http://[::1]/loopback.png',
            'http://[fe80::1]/linklocal.png',
            'http://[fc00::1]/ula.png',
            'http://0x7f000001/obfuscated.png',
            'http://foo.local/printer.png',
        ]) {
            expect(validateArchiveAssetUrl(ssrfUrl), ssrfUrl).toEqual({ok: false, reason: 'ssrf-blocked'});
        }
        expect(validateArchiveAssetUrl('https://cdn.example.com/fig1.png')).toEqual({
            ok: true,
            url: 'https://cdn.example.com/fig1.png',
        });
    });

    it('inlines valid public assets with redirect:error and credentials:omit, enforcing 2MiB/15MiB budgets', async () => {
        expect(DEFAULT_BILINGUAL_ARCHIVE_BUDGET.maxSingleAssetBytes).toBe(2 * 1024 * 1024);
        expect(DEFAULT_BILINGUAL_ARCHIVE_BUDGET.maxTotalArchiveBytes).toBe(15 * 1024 * 1024);

        const seenInits: RequestInit[] = [];
        const streamOf = (chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({
            start(controller) {
                for (const c of chunks) controller.enqueue(c);
                controller.close();
            },
        });

        const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            seenInits.push(init ?? {});
            const url = String(input);
            if (url.endsWith('/ok.png')) {
                return new Response(streamOf([new Uint8Array([137, 80, 78, 71])]), {
                    status: 200,
                    headers: {'content-type': 'image/png; charset=binary', 'content-length': '4'},
                });
            }
            if (url.endsWith('/no-body.png')) {
                const res = new Response(new Uint8Array([1, 2, 3]), {status: 200, headers: {'content-type': 'image/png'}});
                Object.defineProperty(res, 'body', {value: null});
                return res;
            }
            if (url.endsWith('/redirect.png')) {
                return new Response(null, {status: 302, headers: {location: 'http://127.0.0.1/'}});
            }
            if (url.endsWith('/redirect-throw.png')) {
                throw new TypeError('Failed to fetch: redirect is not allowed');
            }
            if (url.endsWith('/not-found.png')) {
                return new Response('missing', {status: 404, headers: {'content-type': 'image/png'}});
            }
            if (url.endsWith('/bad-mime.js')) {
                return new Response('alert(1)', {status: 200, headers: {'content-type': 'application/javascript'}});
            }
            if (url.endsWith('/header-huge.png')) {
                return new Response('x', {status: 200, headers: {'content-type': 'image/png', 'content-length': '999999'}});
            }
            if (url.endsWith('/stream-huge.png')) {
                return new Response(streamOf([new Uint8Array(60), new Uint8Array(60)]), {
                    status: 200,
                    headers: {'content-type': 'image/png'},
                });
            }
            if (url.endsWith('/stream-error.png')) {
                const failing = new ReadableStream<Uint8Array>({
                    pull() { throw new Error('stream broken'); },
                });
                return new Response(failing, {status: 200, headers: {'content-type': 'image/png'}});
            }
            if (url.endsWith('/budget-ok.png')) {
                return new Response(streamOf([new Uint8Array(90)]), {
                    status: 200,
                    headers: {'content-type': 'image/png'},
                });
            }
            if (url.endsWith('/budget-over.png')) {
                return new Response(streamOf([new Uint8Array(50)]), {
                    status: 200,
                    headers: {'content-type': 'image/png'},
                });
            }
            if (url.endsWith('/no-body-huge.png')) {
                const res = new Response(new Uint8Array(200), {status: 200, headers: {'content-type': 'image/png'}});
                Object.defineProperty(res, 'body', {value: null});
                return res;
            }
            if (url.endsWith('/no-content-type.png')) {
                return new Response(new Uint8Array([1]), {status: 200});
            }
            if (url.endsWith('/non-error-throw.png')) {
                throw 'string-failure';
            }
            if (url.endsWith('/slow-timeout.png')) {
                return new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true});
                });
            }
            throw new Error('network down');
        });

        const result = await fetchArchiveAssets(
            [
                'https://cdn.example.com/ok.png',
                'https://cdn.example.com/ok.png', // deduplicated
                'https://cdn.example.com/no-body.png',
                'https://cdn.example.com/no-body-huge.png',
                'https://cdn.example.com/no-content-type.png',
                'https://cdn.example.com/non-error-throw.png',
                'http://127.0.0.1/ssrf.png',
                'https://cdn.example.com/redirect.png',
                'https://cdn.example.com/redirect-throw.png',
                'https://cdn.example.com/not-found.png',
                'https://cdn.example.com/bad-mime.js',
                'https://cdn.example.com/header-huge.png',
                'https://cdn.example.com/stream-huge.png',
                'https://cdn.example.com/stream-error.png',
                'https://cdn.example.com/net-error.png',
                'https://cdn.example.com/budget-ok.png',
                'https://cdn.example.com/budget-over.png',
            ],
            {
                budget: {maxSingleAssetBytes: 100, maxTotalArchiveBytes: 110, maxFetchConcurrency: 1, fetchTimeoutMs: 5000},
                fetchImpl,
            },
        );

        expect(result.inlined.get('https://cdn.example.com/ok.png')).toMatch(/^data:image\/png;base64,/u);
        expect(result.inlined.get('https://cdn.example.com/no-body.png')).toMatch(/^data:image\/png;base64,/u);
        expect(result.inlined.get('https://cdn.example.com/budget-ok.png')).toMatch(/^data:image\/png;base64,/u);
        expect(result.truncated).toBe(true);
        for (const init of seenInits) {
            expect(init.redirect).toBe('error');
            expect(init.credentials).toBe('omit');
            expect(init.referrerPolicy).toBe('no-referrer');
        }
        const reasons = new Map(result.skippedAssets.map(item => [item.url, item.reason]));
        expect(reasons.get('http://127.0.0.1/ssrf.png')).toBe('ssrf-blocked');
        expect(reasons.get('https://cdn.example.com/redirect.png')).toBe('redirect-blocked');
        expect(reasons.get('https://cdn.example.com/redirect-throw.png')).toBe('redirect-blocked');
        expect(reasons.get('https://cdn.example.com/not-found.png')).toBe('network-error');
        expect(reasons.get('https://cdn.example.com/bad-mime.js')).toBe('unsupported-content-type');
        expect(reasons.get('https://cdn.example.com/header-huge.png')).toBe('asset-too-large');
        expect(reasons.get('https://cdn.example.com/stream-huge.png')).toBe('asset-too-large');
        expect(reasons.get('https://cdn.example.com/stream-error.png')).toBe('network-error');
        expect(reasons.get('https://cdn.example.com/net-error.png')).toBe('network-error');
        expect(reasons.get('https://cdn.example.com/budget-over.png')).toBe('budget-exceeded');

        // 超时触发 catch 内的 abortCtx.didTimeout() 分支。
        const timedOutResult = await fetchArchiveAssets(
            ['https://cdn.example.com/slow-timeout.png'],
            {budget: {fetchTimeoutMs: 10}, fetchImpl},
        );
        expect(timedOutResult.skippedAssets).toEqual([{url: 'https://cdn.example.com/slow-timeout.png', reason: 'timeout'}]);

        // 预算已耗尽后直接短路跳过 & 外部 signal 已中止路径。
        const aborted = new AbortController();
        aborted.abort();
        const abortedResult = await fetchArchiveAssets(['https://cdn.example.com/a.png'], {signal: aborted.signal, fetchImpl});
        expect(abortedResult.skippedAssets).toEqual([{url: 'https://cdn.example.com/a.png', reason: 'timeout'}]);

        // 并发竞争下触发总预算已满与最终总预算检查分支。
        const raceResult = await fetchArchiveAssets(
            ['https://cdn.example.com/a.png', 'https://cdn.example.com/b.png', 'https://cdn.example.com/c.png'],
            {
                budget: {maxSingleAssetBytes: 60, maxTotalArchiveBytes: 60, maxFetchConcurrency: 2, fetchTimeoutMs: 5000},
                fetchImpl: async () => new Response(new Uint8Array(60), {status: 200, headers: {'content-type': 'image/png'}}),
            },
        );
        expect(raceResult.inlined.size).toBe(1);
        expect(raceResult.truncated).toBe(true);
        expect(raceResult.skippedAssets.every(item => item.reason === 'budget-exceeded')).toBe(true);

        // 默认参数（不传 fetchImpl）在 SSRF 拦截后不发起真实网络请求。
        const defaultOptsResult = await fetchArchiveAssets(['http://127.0.0.1/default-blocked.png']);
        expect(defaultOptsResult.skippedAssets).toEqual([{url: 'http://127.0.0.1/default-blocked.png', reason: 'ssrf-blocked'}]);
    });
});

describe('document bilingual archive export/restore & 8-language i18n', () => {
    it('exports PDF/EPUB/Markdown/HTML/TXT documents and losslessly restores them', () => {
        const pdfDoc: ParsedDocument = {
            fileName: 'paper.pdf',
            format: 'pdf',
            label: 'PDF',
            segments: [
                {id: 0, source: 'Title', role: 'title'},
                {id: 1, source: 'Quote text', role: 'note'},
                {id: 2, source: 'List item', role: 'list-item'},
            ],
            parts: [],
            binary: {
                kind: 'pdf',
                bytes: new Uint8Array([1]),
                pages: [{pageNumber: 1, width: 100, height: 100, segmentIndexes: [0, 1, 2], blocks: []}],
            },
        };
        const exported = exportDocumentBilingualArchive({
            document: pdfDoc,
            translations: ['标题', '引用文本', '列表项'],
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            generatorVersion: '0.0.44',
            sourceUrl: 'https://arxiv.org/pdf/1706.03762',
            annotations: [
                {id: 'n1', page: 1, kind: 'highlight', color: 'pink', quote: 'Title', note: 'Great', rects: []},
                {id: 'n2', page: 1, kind: 'highlight', color: '' as unknown as 'pink', quote: 'Bare', note: '', rects: []},
            ],
        });
        expect(exported.manifest.sourceKind).toBe('pdf-reflow');
        expect(exported.manifest.segments[0]).toMatchObject({pageNumber: 1, headingLevel: 1, role: 'heading'});

        const restored = restoreDocumentFromBilingualArchive(exported.html);
        expect(restored).not.toBeNull();
        expect(restored!.document.fileName).toBe('paper.pdf');
        expect(restored!.document.segments.map(s => s.source)).toEqual(['Title', 'Quote text', 'List item']);
        expect(restored!.translations).toEqual(['标题', '引用文本', '列表项']);
        expect(restored!.highlights).toHaveLength(2);

        // 回导缺省译文与空白标题时使用 fallbackFileName。
        const blankTitleHtml = exported.html
            .replace('"title":"paper.pdf"', '"title":"   "')
            .replace('"translation":"标题",', '');
        const restoredFallback = restoreDocumentFromBilingualArchive(blankTitleHtml, 'fallback.html');
        expect(restoredFallback?.document.fileName).toBe('fallback.html');
        expect(restoredFallback?.translations[0]).toBe('');

        // EPUB / Markdown / HTML / TXT sourceKind 映射与 CFI 写入。
        const epubDoc: ParsedDocument = {
            fileName: 'book.epub',
            format: 'epub',
            label: 'ePub',
            segments: [{id: 0, source: 'Chapter 1'}],
            parts: [],
            binary: {kind: 'epub', bytes: new Uint8Array([1]), chapters: [{path: 'ch1.xhtml', source: '<p>Chapter 1</p>', segmentOffset: 0, segmentCount: 1, title: 'Ch1'}]},
        };
        const epubExport = exportDocumentBilingualArchive({
            document: epubDoc,
            translations: ['第一章'],
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            generatorVersion: '0.0.44',
        });
        expect(epubExport.manifest.sourceKind).toBe('epub-chapter');
        expect(epubExport.manifest.segments[0]?.cfi).toBe('epubcfi(/6/2!/4/2)');

        for (const [format, expectedKind] of [['markdown', 'markdown'], ['html', 'web-page'], ['txt', 'document']] as const) {
            const doc: ParsedDocument = {fileName: `f.${format}`, format, label: format, segments: [{id: 0, source: 'Hi'}], parts: []};
            expect(exportDocumentBilingualArchive({
                document: doc,
                translations: [],
                sourceLanguage: 'en',
                targetLanguage: 'zh-CN',
                generatorVersion: '0.0.44',
            }).manifest.sourceKind).toBe(expectedKind);
        }

        // 无段落或非归档 HTML 回退 null。
        expect(restoreDocumentFromBilingualArchive('<html>plain</html>')).toBeNull();
        const emptyArchive = buildBilingualArchiveHtml({
            title: 'Empty',
            sourceKind: 'document',
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            generatorVersion: '0.0.44',
            segments: [],
        });
        expect(restoreDocumentFromBilingualArchive(emptyArchive.html)).toBeNull();
    });

    it('ships complete, placeholder-consistent 8-language i18n bundles for bilingualArchive', () => {
        const baseKeys = Object.keys(bilingualArchiveChineseMessages).sort() as (keyof typeof bilingualArchiveChineseMessages)[];
        expect(baseKeys.length).toBeGreaterThanOrEqual(10);
        for (const {value: locale} of UI_LANGUAGE_OPTIONS) {
            const bundle = bilingualArchiveMessages[locale];
            expect(Object.keys(bundle).sort(), locale).toEqual(baseKeys);
            for (const key of baseKeys) {
                expect(bundle[key]?.trim(), `${locale}:${key}`).not.toBe('');
                expect(bundle[key], `${locale}:${key}`).not.toMatch(/^\[[a-z]{2}-[A-Z]{2}\]/u);
                const expectedParams = [...bilingualArchiveChineseMessages[key].matchAll(/\{(\w+)\}/gu)].map(m => m[1]).sort();
                const actualParams = [...bundle[key].matchAll(/\{(\w+)\}/gu)].map(m => m[1]).sort();
                expect(actualParams, `${locale}:${key}`).toEqual(expectedParams);
            }
        }
    });

    it('stripActiveArchiveHtml single-pass scanner handles unclosed declarations/tags, false closes, quotes, META CSP, and literal <', () => {
        expect(stripActiveArchiveHtml('<?xml version="1.0"')).toBe('');
        expect(stripActiveArchiveHtml('<!doctype html')).toBe('');
        expect(stripActiveArchiveHtml('ok<script>alert(1)</scriptx>still</script>done')).toBe('okdone');
        expect(stripActiveArchiveHtml('ok<script>unclosed')).toBe('ok');
        expect(stripActiveArchiveHtml('ok<script')).toBe('ok');
        expect(stripActiveArchiveHtml('ok<base href="https://evil.test"')).toBe('ok');
        expect(stripActiveArchiveHtml('ok<p unclosed')).toBe('ok<p unclosed');
        expect(stripActiveArchiveHtml('<META HTTP-EQUIV="Content-Security-Policy" content="default-src *"><p disabled data-x="a>b" data-y=\'open>txt')).not.toMatch(/meta/iu);
        expect(stripActiveArchiveHtml('<div class="safe" checked data-v=plain href="vbscript:evil"/><p>a < 5</p>'))
            .toBe('<div class="safe" checked data-v=plain href="#"/><p>a < 5</p>');
        expect(stripActiveArchiveHtml('<p onclick=bad() data-a="ok">text</p>')).toBe('<p data-a="ok">text</p>');
        expect(stripActiveArchiveHtml('<p data-k=val>x</p>')).toBe('<p data-k=val>x</p>');
        expect(stripActiveArchiveHtml('<p data-q="unterminated')).toBe('<p data-q="unterminated');
        expect(stripActiveArchiveHtml('<p>1 <2 and </p>')).toBe('<p>1 <2 and </p>');
        expect(stripActiveArchiveHtml('<span data-u=\'unclosed')).toBe('<span data-u=\'unclosed');
        expect(stripActiveArchiveHtml('<img src="data:text/html,<script>" alt="ok">')).toBe('<img src="#" alt="ok">');
        expect(stripActiveArchiveHtml('<p data-z = "a" onfocus = "x" >ok</p>')).toBe('<p data-z= "a">ok</p>');
        expect(stripActiveArchiveHtml('<p data-a = "unclosed"')).toBe('<p data-a = "unclosed"');
        expect(stripActiveArchiveHtml('<p data-q="abc"  >ok</p>')).toBe('<p data-q="abc">ok</p>');
        expect(stripActiveArchiveHtml('a<script>1</script  >b<script>2</scriptx')).toBe('ab');
        expect(stripActiveArchiveHtml('a<script>1</script')).toBe('a');
        expect(stripActiveArchiveHtml('abc<')).toBe('abc<');
        expect(stripActiveArchiveHtml('<?foo?><!comment><p>hi</p>')).toBe('<?foo?><!comment><p>hi</p>');
        // Slash-separated attribute XSS vectors and void <embed>
        expect(stripActiveArchiveHtml('<img/onerror=alert(1)>')).toBe('<img>');
        expect(stripActiveArchiveHtml('<svg/onload=alert(1)>')).toBe('<svg>');
        expect(stripActiveArchiveHtml('<a/href=javascript:alert(1)>link</a>')).toBe('<a href="#">link</a>');
        expect(stripActiveArchiveHtml('<img/src="https://ok.test/a.png"/onerror="alert(1)"/>')).toBe('<img src="https://ok.test/a.png"/>');
        expect(stripActiveArchiveHtml('<img/>')).toBe('<img/>');
        expect(stripActiveArchiveHtml('<div //>ok</div>')).toBe('<div/>ok</div>');
        expect(stripActiveArchiveHtml('<embed src="evil.swf"><p>kept</p>')).toBe('<p>kept</p>');
        // Entity-encoded / control-char URL schemes, safe-scheme allowlist, and entity-encoded meta http-equiv
        expect(stripActiveArchiveHtml('<a href="&#106;avascript:alert(1)">e1</a>')).toBe('<a href="#">e1</a>');
        expect(stripActiveArchiveHtml('<a href="java&#x09;script:alert(1)">e2</a>')).toBe('<a href="#">e2</a>');
        expect(stripActiveArchiveHtml('<img src="data:image/svg+xml,<svg onload=1>">')).toBe('<img src="#">');
        expect(stripActiveArchiveHtml('<img src="data:image/png;base64,AAAA">')).toBe('<img src="data:image/png;base64,AAAA">');
        expect(stripActiveArchiveHtml('<a href="path/a:b">rel</a><a href="#top">top</a><a href="">empty</a><a href="plain.html">p</a>'))
            .toBe('<a href="path/a:b">rel</a><a href="#top">top</a><a href="">empty</a><a href="plain.html">p</a>');
        expect(stripActiveArchiveHtml('<a href="a?x:y">q</a><a href="a#x:y">h</a>'))
            .toBe('<a href="a?x:y">q</a><a href="a#x:y">h</a>');
        expect(stripActiveArchiveHtml('<meta http-equiv="&#114;efresh" content="0;url=https://evil.test"><p>ok</p>')).toBe('<p>ok</p>');
        expect(stripActiveArchiveHtml('<meta http-equiv="content&#x2d;security&#x2d;policy" content="default-src *"><p>ok</p>')).toBe('<p>ok</p>');
        // Closing tag variants with / or whitespace attribute separator must not swallow to EOF
        expect(stripActiveArchiveHtml('a<script>1</script/foo><p>kept</p>')).toBe('a<p>kept</p>');
        expect(stripActiveArchiveHtml('a<script>1</script x><p>kept</p>')).toBe('a<p>kept</p>');
        expect(stripActiveArchiveHtml('a<script>1</script foo')).toBe('a');
    });
});
