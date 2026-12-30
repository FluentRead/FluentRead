/**
 * @file tests/imageArticleFidelity.test.ts
 * 验证图片文章翻译批次 3 的技术标记完整性、超宽行路径近似重叠拼接、文档 OCR 规范化、提示词文章一致性及后台翻译器的技术行跳过与译后还原。
 */
import {describe, expect, it, vi} from 'vitest';
import {
    extractTechnicalTokens,
    isNonTranslatableTechnicalLine,
    normalizeTechnicalTokenWhitespace,
    restoreCorruptedTechnicalTokens,
} from '@/src/features/image-translation/core/technicalTokens';
import {
    pruneEnhancedSpuriousSpaces,
    stitchSplitLineTexts,
} from '@/src/features/image-translation/ocr/wideLineSplit';
import {normalizeDocumentOcrText} from '@/src/features/image-translation/ocr/documentOcrPostProcess';
import {
    ARTICLE_PROSE_COHERENCE_INSTRUCTION,
    IMAGE_PROMPT_LIMITS,
    buildEntityPreservationInstruction,
    buildImageContextPrompt,
} from '@/src/features/image-translation/translation/imagePrompting';
import {
    translateImageTexts,
    type ImageTextTranslationDependencies,
} from '@/src/features/image-translation/background/imageTextTranslator';

describe('core/technicalTokens', () => {
    it('repairs spurious horizontal spaces inside Unix paths, URLs, handles, and identifiers without breaking prose', () => {
        expect(normalizeTechnicalTokenWhitespace('')).toBe('');
        expect(normalizeTechnicalTokenWhitespace('/private/var/db/assets')).toBe('/private/var/db/assets');
        expect(normalizeTechnicalTokenWhitespace('plain sentence without slash')).toBe('plain sentence without slash');

        expect(normalizeTechnicalTokenWhitespace('/private/var/ db/accessoryupdater/uarpd/assets:'))
            .toBe('/private/var/db/accessoryupdater/uarpd/assets:');
        expect(normalizeTechnicalTokenWhitespace('See / private / var / db/assets for details.'))
            .toBe('See /private/var/db/assets for details.');
        expect(normalizeTechnicalTokenWhitespace('https:// mesu.apple.com/assets/ com_apple_MobileAsset_UARP_A3064'))
            .toBe('https://mesu.apple.com/assets/com_apple_MobileAsset_UARP_A3064');
        expect(normalizeTechnicalTokenWhitespace('u/Familiar _Jaguar4489 · r/ ios · u / other_user'))
            .toBe('u/Familiar_Jaguar4489 · r/ios · u/other_user');
        expect(normalizeTechnicalTokenWhitespace('com _apple_MobileAsset and foo_ bar'))
            .toBe('com_apple_MobileAsset and foo_bar');

        // Ordinary prose slashes remain untouched
        expect(normalizeTechnicalTokenWhitespace('yes / no and read / write')).toBe('yes / no and read / write');
        expect(normalizeTechnicalTokenWhitespace('2026 / 01 / 02')).toBe('2026 / 01 / 02');
        expect(normalizeTechnicalTokenWhitespace('r / d team')).toBe('r / d team');
        expect(normalizeTechnicalTokenWhitespace('人工智能 / 机器学习')).toBe('人工智能 / 机器学习');
    });

    it('detects standalone pure technical lines including wrapped URL continuation tails', () => {
        expect(isNonTranslatableTechnicalLine('')).toBe(false);
        expect(isNonTranslatableTechnicalLine('   ')).toBe(false);

        // Pure URLs
        const wrappedUrl = 'https://mesu.apple.com/assets/com_apple_MobileAsset_UARP_A3064/com_apple_MobileAsset_UARP_A3064.x';
        expect(isNonTranslatableTechnicalLine(wrappedUrl)).toBe(true);
        expect(isNonTranslatableTechnicalLine('http://example.com/path')).toBe(true);
        expect(isNonTranslatableTechnicalLine('www.example.com/docs')).toBe(true);
        expect(isNonTranslatableTechnicalLine('https://example.com Still wrong as of today.')).toBe(false);

        // Wrapped URL continuation tail
        expect(isNonTranslatableTechnicalLine('ml', wrappedUrl)).toBe(true);
        expect(isNonTranslatableTechnicalLine('html', 'https://example.com/page.ht')).toBe(true);
        expect(isNonTranslatableTechnicalLine('index.html', 'https://example.com/docs/')).toBe(true);
        expect(isNonTranslatableTechnicalLine('ml', 'Not a URL sentence')).toBe(false);
        expect(isNonTranslatableTechnicalLine('ml')).toBe(false);
        expect(isNonTranslatableTechnicalLine('Still wrong', wrappedUrl)).toBe(false);
        expect(isNonTranslatableTechnicalLine('a'.repeat(65), 'https://example.com/')).toBe(false);
        expect(isNonTranslatableTechnicalLine('About', 'https://example.com')).toBe(false);
        expect(isNonTranslatableTechnicalLine('next', 'https://example.com/page.html')).toBe(false);

        // Pure Unix / Windows paths
        expect(isNonTranslatableTechnicalLine('/private/var/db/accessoryupdater/uarpd/assets:')).toBe(true);
        expect(isNonTranslatableTechnicalLine('/private/var/ db/accessoryupdater/uarpd/assets')).toBe(true);
        expect(isNonTranslatableTechnicalLine('C:\\Users\\Alice\\firmware\\catalog.xml')).toBe(true);
        expect(isNonTranslatableTechnicalLine('See /private/var/db/assets for more')).toBe(false);

        // Pure handles
        expect(isNonTranslatableTechnicalLine('r/ios')).toBe(true);
        expect(isNonTranslatableTechnicalLine('u/Familiar_Jaguar4489')).toBe(true);
        expect(isNonTranslatableTechnicalLine('@apple_dev')).toBe(true);
        expect(isNonTranslatableTechnicalLine('r/ios · 2d ago')).toBe(false);
    });

    it('extracts deduplicated technical tokens without double-extracting URL subpaths', () => {
        expect(extractTechnicalTokens('ordinary prose only')).toEqual([]);

        const sample = [
            'Check https://mesu.apple.com/assets/com_apple_MobileAsset_UARP_A3064.xml.',
            'Again https://mesu.apple.com/assets/com_apple_MobileAsset_UARP_A3064.xml',
            'Path /private/var/ db/accessoryupdater/uarpd/assets:',
            'Windows C:\\Users\\Alice\\logs\\out.txt,',
            'Posted in r/ios by u/Familiar_Jaguar4489 cc @support.',
        ].join(' ');

        expect(extractTechnicalTokens(sample)).toEqual([
            'https://mesu.apple.com/assets/com_apple_MobileAsset_UARP_A3064.xml',
            '/private/var/db/accessoryupdater/uarpd/assets',
            'C:\\Users\\Alice\\logs\\out.txt',
            'r/ios',
            'u/Familiar_Jaguar4489',
            '@support',
        ]);

        // Real www. URL without slash is extracted; malformed bare prefixes are ignored
        expect(extractTechnicalTokens('visit www.example.com today')).toEqual(['www.example.com']);
        expect(extractTechnicalTokens('https://...')).toEqual([]);
        expect(extractTechnicalTokens('visit www... ok')).toEqual([]);
    });

    it('deterministically restores corrupted technical tokens in translated output without mangling prose', () => {
        expect(restoreCorruptedTechnicalTokens('', '译文')).toBe('译文');
        expect(restoreCorruptedTechnicalTokens('/a/b', '')).toBe('');
        expect(restoreCorruptedTechnicalTokens('Ordinary sentence.', '普通句子。')).toBe('普通句子。');

        const sourcePath = 'The culprit is /private/var/db/accessoryupdater/uarpd/assets: 12.81 GB.';
        expect(
            restoreCorruptedTechnicalTokens(
                sourcePath,
                '罪魁祸首是 /private/var/ db/accessoryupdater/uarpd/assets：12.81 GB。',
            ),
        ).toBe('罪魁祸首是 /private/var/db/accessoryupdater/uarpd/assets：12.81 GB。');

        // Already intact token stays untouched
        expect(
            restoreCorruptedTechnicalTokens(sourcePath, '罪魁祸首是 /private/var/db/accessoryupdater/uarpd/assets：12.81 GB。'),
        ).toBe('罪魁祸首是 /private/var/db/accessoryupdater/uarpd/assets：12.81 GB。');

        // Broken handle across space and newline
        expect(
            restoreCorruptedTechnicalTokens(
                'u/Familiar_Jaguar4489 Human Detected',
                'u/Familiar\n_Jaguar4489 人类被检测到',
            ),
        ).toBe('u/Familiar_Jaguar4489 人类被检测到');

        // Broken subreddit handle
        expect(restoreCorruptedTechnicalTokens('r/ios · 2d ago', 'r / ios · 2 天前')).toBe('r/ios · 2 天前');

        // Very short handle (<4 chars) skipped to avoid false positives
        expect(restoreCorruptedTechnicalTokens('ping @ab now', '联系 @ a b 现在')).toBe('联系 @ a b 现在');

        // Raw OCR source containing stray spaces still restores clean canonical path
        expect(
            restoreCorruptedTechnicalTokens(
                '/private/var/ db/accessoryupdater/uarpd/assets',
                '/private/var/ db/accessoryupdater/uarpd/assets',
            ),
        ).toBe('/private/var/db/accessoryupdater/uarpd/assets');

        // Path ending with trailing slash exercises non-alphanumeric suffix boundary
        expect(
            restoreCorruptedTechnicalTokens(
                'dir /var/log/nginx/',
                '目录 /var/ log/nginx/',
            ),
        ).toBe('目录 /var/log/nginx/');
    });
});

describe('ocr/wideLineSplit technical token stitching and space pruning', () => {
    it('stitches fuzzy 1-char-error overlaps and technical slash/underscore boundaries without extra spaces', () => {
        // Fuzzy 1-char error near left cut edge -> trust right interior
        expect(stitchSplitLineTexts(['/private/var/db/accessp', 'cessoryupdater/uarpd/assets']))
            .toBe('/private/var/db/accessoryupdater/uarpd/assets');

        // Fuzzy 1-char error near right cut edge -> trust left interior
        expect(stitchSplitLineTexts(['/private/var/db/accesso', 'pessoryupdater/uarpd/assets']))
            .toBe('/private/var/db/accessoryupdater/uarpd/assets');

        // More than 1 mismatch in path with long right slash continuation -> join without extra space
        expect(stitchSplitLineTexts(['/private/var/db/accesso', 'pryupdater/uarpd/assets']))
            .toBe('/private/var/db/accessopryupdater/uarpd/assets');

        // Direct slash/underscore split boundary
        expect(stitchSplitLineTexts(['/private/var/db/', 'accessoryupdater/uarpd/assets']))
            .toBe('/private/var/db/accessoryupdater/uarpd/assets');
        expect(stitchSplitLineTexts(['https://mesu.apple.com/assets/com_apple', '_MobileAsset_UARP_A3064']))
            .toBe('https://mesu.apple.com/assets/com_apple_MobileAsset_UARP_A3064');
        expect(stitchSplitLineTexts(['/private/var/db', '/accessoryupdater']))
            .toBe('/private/var/db/accessoryupdater');

        // Ordinary prose and short slash words keep space
        expect(stitchSplitLineTexts(['/etc/hosts', 'and/or'])).toBe('/etc/hosts and/or');
        expect(stitchSplitLineTexts(['longidentifier', 'differentword'])).toBe('longidentifier differentword');
        expect(stitchSplitLineTexts(['hello world', 'next phrase'])).toBe('hello world next phrase');
    });

    it('reuses technical whitespace normalization inside pruneEnhancedSpuriousSpaces', () => {
        expect(pruneEnhancedSpuriousSpaces('/private/var/ db/accessoryupdater/uarpd/assets'))
            .toBe('/private/var/db/accessoryupdater/uarpd/assets');
        expect(pruneEnhancedSpuriousSpaces('u/Familiar _Jaguar4489'))
            .toBe('u/Familiar_Jaguar4489');
        expect(pruneEnhancedSpuriousSpaces('https:// foo.com/a/ b/c'))
            .toBe('https://foo.com/a/b/c');
        expect(pruneEnhancedSpuriousSpaces('N VIDIA /private/var/ db/assets'))
            .toBe('NVIDIA /private/var/db/assets');
    });
});

describe('ocr/documentOcrPostProcess technical token preservation', () => {
    it('repairs spurious spaces in technical tokens while preserving CJK rules and numeric protection', () => {
        expect(normalizeDocumentOcrText('/private/var/ db/accessoryupdater/uarpd/assets:', 'en'))
            .toBe('/private/var/db/accessoryupdater/uarpd/assets:');
        expect(normalizeDocumentOcrText('u/Familiar _Jaguar4489 · r/ ios', 'en'))
            .toBe('u/Familiar_Jaguar4489 · r/ios');
        expect(normalizeDocumentOcrText('https:// mesu.apple.com/assets/com _apple_MobileAsset', 'en'))
            .toBe('https://mesu.apple.com/assets/com_apple_MobileAsset');
        expect(normalizeDocumentOcrText('●   /private/var/ db/assets', 'en'))
            .toBe('• /private/var/db/assets');
        expect(normalizeDocumentOcrText(' 45.58 GB ', 'en')).toBe('45.58 GB');
        expect(normalizeDocumentOcrText('系 统 数 据', 'zh-CN')).toBe('系统数据');
    });
});

describe('translation/imagePrompting technical IDs and article prose instruction', () => {
    it('instructs preservation of filesystem paths, handles, model/build/feedback IDs, and URLs', () => {
        const single = buildEntityPreservationInstruction('single', 'Simplified Chinese (zh-Hans)');
        const batch = buildEntityPreservationInstruction('batch', 'Simplified Chinese (zh-Hans)');

        for (const text of [single, batch]) {
            expect(text).toContain('filesystem paths (e.g. /path/to/file)');
            expect(text).toContain('subreddit/user handles (r/..., u/..., @...)');
            expect(text).toContain('A3064, 9B47, FB26056705');
            expect(text).toContain('verbatim without inserting spaces');
        }
    });

    it('includes articleProse coherence instruction only for non-manga article batches and stays within budgets', () => {
        const articlePrompt = buildImageContextPrompt({
            mode: 'batch',
            targetLanguage: 'zh-Hans',
            pageContext: {
                title: 'A'.repeat(IMAGE_PROMPT_LIMITS.title + 50),
                articleProse: true,
            },
        });
        expect(articlePrompt).toContain(ARTICLE_PROSE_COHERENCE_INSTRUCTION);
        expect(articlePrompt).toContain('2d ago');
        expect(articlePrompt).toContain('2 days ago');
        expect(articlePrompt).toContain('3h ago');

        const mangaArticlePrompt = buildImageContextPrompt({
            mode: 'batch',
            targetLanguage: 'zh-Hans',
            pageContext: {
                manga: true,
                articleProse: true,
            },
        });
        expect(mangaArticlePrompt).not.toContain(ARTICLE_PROSE_COHERENCE_INSTRUCTION);

        const regularPrompt = buildImageContextPrompt({
            mode: 'batch',
            targetLanguage: 'zh-Hans',
            pageContext: {},
        });
        expect(regularPrompt).not.toContain(ARTICLE_PROSE_COHERENCE_INSTRUCTION);
    });
});

describe('background/imageTextTranslator article prose detection, technical line bypass, and token restoration', () => {
    function createDeps(
        overrides: Partial<ImageTextTranslationDependencies> = {},
    ): {deps: ImageTextTranslationDependencies; translateTexts: ReturnType<typeof vi.fn>} {
        const defaultTranslate = vi.fn(async (req: {origin: string | string[]}) => (
            Array.isArray(req.origin) ? req.origin.map(item => `译:${item}`) : `译:${req.origin}`
        ));
        const deps: ImageTextTranslationDependencies = {
            getTranslationService: () => 'openai',
            supportsBatchTranslation: () => true,
            supportsAIMultiSegment: () => true,
            isTextContextEnabled: () => true,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'en', to: 'zh-Hans'}),
            translateTexts: defaultTranslate,
            ...overrides,
        };
        return {
            translateTexts: deps.translateTexts as ReturnType<typeof vi.fn>,
            deps,
        };
    }

    it('detects multi-paragraph article prose batches and passes articleProse instruction', async () => {
        const wrappedUrl = 'https://mesu.apple.com/assets/com_apple_MobileAsset_UARP_A3064/com_apple_MobileAsset_UARP_A3064.x';
        const articleLines = [
            'r/ios · 2d ago',
            'u/Familiar_Jaguar4489',
            'AirPods Pro 3 ate 12.81 GB of my iPhone storage in 3 days — it is a typo in Apple firmware catalog',
            'Got AirPods Pro 3 on Dec 24. By Dec 27 my 128GB iPhone 16 Plus had 359 MB free and System Data was 45.58 GB.',
            'I pulled a filesystem snapshot instead of resetting, and the culprit is /private/var/db/accessoryupdater/uarpd/assets: 12.81 GB.',
            'Why: Apple\'s firmware catalog for the left bud (A3064) lists build 9B47 as version major 91, minor 3431000029700000.',
            wrappedUrl,
            'ml',
            'This was reported on the Apple Developer Forums on Dec 20 (thread 865782, feedback FB26056705).',
        ];
        const {deps, translateTexts} = createDeps({
            translateTexts: vi.fn(async (req: {origin: string | string[]}) => {
                const list = Array.isArray(req.origin) ? req.origin : [req.origin];
                return list.map(item => {
                    if (item === 'r/ios · 2d ago') return 'r / ios · 2 天前';
                    if (item.includes('/private/var/db/accessoryupdater/uarpd/assets')) {
                        return '罪魁祸首是 /private/var/ db/accessoryupdater/uarpd/assets：12.81 GB。';
                    }
                    if (item.includes('A3064') && item.includes('9B47')) {
                        return '原因：苹果左耳机（A3064）固件目录将构建 9B47 标为主版本 91。';
                    }
                    if (item.includes('FB26056705')) {
                        return '此事已于 12 月 20 日在苹果开发者论坛上报（帖子 865782，反馈 FB26056705）。';
                    }
                    return `译:${item}`;
                });
            }),
        });

        const result = await translateImageTexts(
            articleLines,
            'Reddit post',
            deps,
            {requestId: 'req-article-1', signal: new AbortController().signal, timeoutMs: 10_000},
            {type: 'fluentReadImageTranslateTexts', texts: articleLines},
        );

        const request = translateTexts.mock.calls[0]![0];
        const sent = request.origin as string[];
        // Pure technical lines (u/handle, wrapped URL, wrapped URL tail 'ml') must be bypassed
        expect(sent).not.toContain('u/Familiar_Jaguar4489');
        expect(sent).not.toContain(wrappedUrl);
        expect(sent).not.toContain('ml');
        // Non-pure line containing handle + relative time is translated
        expect(sent).toContain('r/ios · 2d ago');
        // Article coherence & ID preservation instructions injected
        const discourse = String(request.discourseContext);
        expect(discourse).toContain(ARTICLE_PROSE_COHERENCE_INSTRUCTION);
        expect(discourse).toContain('A3064, 9B47, FB26056705');

        // Pure lines preserved verbatim; corrupted tokens restored; IDs intact
        expect(result.translations[0]).toBe('r/ios · 2 天前');
        expect(result.translations[1]).toBe('u/Familiar_Jaguar4489');
        expect(result.translations[4]).toBe('罪魁祸首是 /private/var/db/accessoryupdater/uarpd/assets：12.81 GB。');
        expect(result.translations[5]).toContain('A3064');
        expect(result.translations[5]).toContain('9B47');
        expect(result.translations[6]).toBe(wrappedUrl);
        expect(result.translations[7]).toBe('ml');
        expect(result.translations[8]).toContain('FB26056705');
    });

    it('restores corrupted technical tokens on non-ordered deduped batch path too', async () => {
        const lines = [
            'u/Familiar_Jaguar4489 Human Detected',
            'See /private/var/db/accessoryupdater/uarpd/assets for logs',
            '/private/var/db/accessoryupdater/uarpd/assets',
        ];
        const {deps, translateTexts} = createDeps({
            getTranslationService: () => 'microsoft',
            supportsAIMultiSegment: () => false,
            supportsNativeBatch: () => true,
            isTextContextEnabled: () => false,
            translateTexts: vi.fn(async (req: {origin: string | string[]}) => {
                const list = Array.isArray(req.origin) ? req.origin : [req.origin];
                return list.map(item => (
                    item.startsWith('u/')
                        ? 'u/Familiar _Jaguar4489 人类被检测到'
                        : '查看 /private/var/ db/accessoryupdater/uarpd/assets 获取日志'
                ));
            }),
        });

        const result = await translateImageTexts(
            lines,
            '',
            deps,
            {requestId: 'req-dedup-1', signal: new AbortController().signal, timeoutMs: 10_000},
            {type: 'fluentReadImageTranslateTexts', texts: lines},
        );
        expect(translateTexts.mock.calls[0]![0].origin).toEqual([
            'u/Familiar_Jaguar4489 Human Detected',
            'See /private/var/db/accessoryupdater/uarpd/assets for logs',
        ]);
        expect(result.translations).toEqual([
            'u/Familiar_Jaguar4489 人类被检测到',
            '查看 /private/var/db/accessoryupdater/uarpd/assets 获取日志',
            '/private/var/db/accessoryupdater/uarpd/assets',
        ]);
    });

    it('does not inject articleProse instruction for short UI dialogs', async () => {
        const {deps, translateTexts} = createDeps();
        await translateImageTexts(
            ['Plate Settings', 'Auto', 'Cancel', 'OK'],
            '',
            deps,
            {requestId: 'req-ui-1', signal: new AbortController().signal, timeoutMs: 10_000},
            {type: 'fluentReadImageTranslateTexts', texts: ['Plate Settings', 'Auto', 'Cancel', 'OK']},
        );
        expect(String(translateTexts.mock.calls[0]![0].discourseContext)).not.toContain(ARTICLE_PROSE_COHERENCE_INSTRUCTION);
    });
});
