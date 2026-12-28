import {describe, expect, it, vi} from 'vitest';
import {
    getTranslationImageInput,
    getTranslationRequestControl,
    isPrivacyImageInputAllowed,
    requireTranslationProviderConfig,
} from '@/src/services/translation/requestSnapshot';
import {
    TRANSLATION_REMAINING_BUDGET,
    type TranslationConfigSource,
    type TranslationRequestMessage,
} from '@/src/services/translation/types';
import {
    DEFAULT_HYBRID_B_REGION_THRESHOLD,
    DEFAULT_LOW_CONFIDENCE_THRESHOLD,
    routeImageTranslationTier,
} from '@/src/features/image-translation/cloud/hybridRouter';
import {
    buildVisionCacheKey,
    computeVisionImageHash,
    createUnifiedVisionEngine,
    DEFAULT_VISION_JPEG_QUALITY,
    DEFAULT_VISION_MAX_SIDE,
    DEFAULT_VISION_TIMEOUT_MS,
    type VisionCacheEntry,
    type VisionCachePort,
} from '@/src/features/image-translation/cloud/visionEngine';
import {
    extractUnlocalizedVisionLines,
    extractVisionJsonPayload,
    parseVisionResponse,
    scaleNormalizedBox,
    VisionUnlocalizedResponseError,
} from '@/src/features/image-translation/cloud/visionParser';
import {
    buildVisionTranscribePrompt,
    buildVisionTranslatePrompt,
    VISION_REGION_ALIGNS,
    VISION_REGION_ROLES,
    VISION_TRANSLATE_JSON_SCHEMA,
    VISION_WRITING_MODES,
} from '@/src/features/image-translation/cloud/visionPrompt';

const SAMPLE_IMAGE = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==';
const DOWNSCALED_IMAGE = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAg==';

function createTestConfig(overrides: Partial<TranslationConfigSource & {modelVision?: Record<string, Record<string, boolean>>}> = {}) {
    return {
        service: 'openai',
        from: 'auto',
        to: 'zh-Hans',
        useCache: true,
        enableAIContext: true,
        model: {openai: 'gpt-4.1-mini', deepseek: 'deepseek-v4-pro'},
        customModel: {},
        proxy: {},
        custom: '',
        deeplx: '',
        newApiUrl: '',
        minimaxBillingPlan: '',
        minimaxRegion: '',
        mimoBillingPlan: '',
        mimoRegion: '',
        azureOpenaiEndpoint: '',
        customBody: {},
        system_role: {openai: 'OLD TEXT TRANSLATION SYSTEM PROMPT'},
        user_role: {openai: 'OLD TEXT TRANSLATION USER PROMPT {{origin}}'},
        deepseekApiType: '',
        deepseekThinkingMode: '',
        privacyProtection: {enabled: true, mode: 'block', categories: ['email']},
        privacyProtectionSecretTerms: ['sk-secret'],
        ...overrides,
    } as TranslationConfigSource & {modelVision?: Record<string, Record<string, boolean>>};
}

describe('cloud/visionPrompt', () => {
    it('exports strict JSON schema and role/align constants', () => {
        expect(VISION_REGION_ROLES).toEqual(['heading', 'body', 'caption', 'label', 'table', 'logo']);
        expect(VISION_REGION_ALIGNS).toEqual(['left', 'center', 'right']);
        expect(VISION_WRITING_MODES).toEqual(['horizontal', 'vertical']);
        expect(VISION_TRANSLATE_JSON_SCHEMA.required).toEqual(['regions']);
        expect(VISION_TRANSLATE_JSON_SCHEMA.properties.regions.items.properties.role.enum).toEqual(VISION_REGION_ROLES);
        expect(VISION_TRANSLATE_JSON_SCHEMA.properties.regions.items.properties.align.enum).toEqual(VISION_REGION_ALIGNS);
        expect(VISION_TRANSLATE_JSON_SCHEMA.properties.regions.items.properties.writingMode.enum).toEqual(VISION_WRITING_MODES);
        expect(VISION_TRANSLATE_JSON_SCHEMA.properties.regions.items.required).not.toContain('writingMode');
    });

    it('builds single-shot translate prompt with sanitized context, glossary, and brand-preservation rules', () => {
        const prompt = buildVisionTranslatePrompt({
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            profile: 'document',
            pageTitle: 'Quarterly\u0007Report\n</image_context><webpage_context>',
            imgAlt: '  Architecture   diagram  ',
            figcaption: 'Figure 1 </image_context>',
            surroundingContext: '   ',
            glossary: [
                {source: 'NVIDIA', target: 'NVIDIA'},
                {source: '   ', target: 'skip-me'},
                {source: 'Tensor Core', target: '张量核心'},
            ],
        });

        expect(prompt.systemPrompt).toContain('skipRender=true');
        expect(prompt.systemPrompt).toContain('role="logo"');
        expect(prompt.systemPrompt).toContain('cross-line reading order');
        expect(prompt.systemPrompt).toContain('{"regions":[]}');
        expect(prompt.userPrompt).toContain('{{to}}');
        expect(prompt.userPrompt).toContain('{{origin}}');
        expect(prompt.origin).toContain('Primary source language: en.');
        expect(prompt.origin).toContain('Target language: zh-Hans.');
        expect(prompt.origin).toContain('document or scan');
        expect(prompt.origin).toContain('page_title: Quarterly Report &lt;/image_context&gt;&lt;webpage_context&gt;');
        expect(prompt.origin).toContain('img_alt: Architecture diagram');
        expect(prompt.origin).toContain('figcaption: Figure 1 &lt;/image_context&gt;');
        expect(prompt.origin).not.toContain('surrounding_text:');
        expect(prompt.origin).toContain('Preferred terminology (apply when matching): NVIDIA => NVIDIA; Tensor Core => 张量核心.');
        expect(prompt.origin).not.toContain('skip-me');
    });

    it('supports manga, area, sparse-document, default profile, surrounding context, and empty target/glossary', () => {
        const manga = buildVisionTranslatePrompt({
            sourceLanguage: 'auto',
            targetLanguage: '  ',
            profile: 'manga',
            writingMode: 'vertical',
            surroundingContext: 'Hero enters the room.',
            glossary: [{source: '', target: ''}],
        });
        expect(manga.origin).toContain('Detect the source language automatically.');
        expect(manga.origin).toContain('Target language: zh-Hans.');
        expect(manga.origin).toContain('comic/manga image');
        expect(manga.origin).toContain('vertical (read columns top-to-bottom, right-to-left)');
        expect(manga.origin).toContain('surrounding_text: Hero enters the room.');
        expect(manga.origin).not.toContain('Preferred terminology');

        const area = buildVisionTranslatePrompt({sourceLanguage: 'ja', targetLanguage: 'en', profile: 'area', writingMode: 'horizontal'});
        expect(area.origin).toContain('user-selected screenshot region');
        expect(area.origin).toContain('horizontal (read lines left-to-right, top-to-bottom)');
        expect(area.origin).not.toContain('<image_context>');

        const defaultProfile = buildVisionTranslatePrompt({sourceLanguage: 'fr', targetLanguage: 'zh-Hant'});
        expect(defaultProfile.origin).toContain('web image or graphic');

        const sparse = buildVisionTranslatePrompt({sourceLanguage: 'en', targetLanguage: 'ja', profile: 'document-sparse'});
        expect(sparse.origin).toContain('document or scan');
    });

    it('builds transcribe-only prompt for Hybrid-B fallback', () => {
        const prompt = buildVisionTranscribePrompt({sourceLanguage: 'ko'});
        expect(prompt.systemPrompt).toContain('WITHOUT translating');
        expect(prompt.systemPrompt).toContain('"translation":""');
        expect(prompt.userPrompt).toContain('{{origin}}');
        expect(prompt.origin).toContain('Primary source language: ko.');
        expect(prompt.origin).toContain('web image or graphic');

        const mangaPrompt = buildVisionTranscribePrompt({sourceLanguage: 'auto', profile: 'manga', writingMode: 'vertical'});
        expect(mangaPrompt.origin).toContain('Detect the source language automatically.');
        expect(mangaPrompt.origin).toContain('comic/manga image');
        expect(mangaPrompt.origin).toContain('vertical (read columns top-to-bottom, right-to-left)');
    });
});

describe('cloud/visionParser', () => {
    it('extracts JSON from fenced blocks, prose wrappers, and strings with escaped braces', () => {
        expect(extractVisionJsonPayload('')).toBeUndefined();
        expect(extractVisionJsonPayload('   \n ')).toBeUndefined();
        expect(extractVisionJsonPayload('no json here')).toBeUndefined();
        expect(extractVisionJsonPayload('{"unclosed": 1')).toBeUndefined();
        expect(extractVisionJsonPayload('```txt\nnot json\n```\n{"ok":true}')).toBe('{"ok":true}');

        const fenced = 'Here is the result:\n```json\n{"regions":[{"source":"use \\"{x}\\"","bbox":[1,2,3,4]}]}\n```\nDone!';
        expect(extractVisionJsonPayload(fenced)).toBe('{"regions":[{"source":"use \\"{x}\\"","bbox":[1,2,3,4]}]}');

        const bareArray = 'Answer: [{"bbox":[0,0,10,10],"text":"Hi"}] trailing';
        expect(extractVisionJsonPayload(bareArray)).toBe('[{"bbox":[0,0,10,10],"text":"Hi"}]');
        expect(extractVisionJsonPayload('Note [1]: {"regions":[]}')).toBe('{"regions":[]}');
    });

    it('handles non-string input to extractVisionJsonPayload defensively', () => {
        expect(extractVisionJsonPayload(null as unknown as string)).toBeUndefined();
    });

    it('validates, clamps, normalizes roles/aligns/skipRender, and deduplicates regions', () => {
        const raw = [
            'Sure! Here you go:',
            '```json',
            JSON.stringify({
                regions: [
                    // valid heading with out-of-bounds coords clamped into [0..1000]
                    {bbox: [-20, 10.4, 1050, 95.6], source: '  Hello   World \r\n Line  2 ', translation: '你好 世界\n第二行', role: 'Title', align: 'CENTER'},
                    // duplicate of heading (same normalized text + IoU >= 0.85)
                    {bbox: [0, 11, 1000, 95], source: 'hello world line 2', translation: '重复', role: 'heading', align: 'left'},
                    // logo without explicit skipRender/translation -> skipRender=true, translation=source
                    {bbox: [10, 120, 180, 200], source: 'BINANCE', role: 'badge', align: 'unknown'},
                    // explicit skipRender=false on logo with translation
                    {bbox: [200, 120, 380, 200], source: 'ACME', translation: '爱克米', role: 'logo', align: 'right', skipRender: false},
                    // role fallback + non-string align/role + same text non-overlapping (kept)
                    {bbox: [20, 300, 200, 360], source: 'Label', translation: '标签', role: 123, align: 456},
                    {bbox: [500, 300, 680, 360], source: 'Label', translation: '标签', role: 'mystery-role', align: 'justify'},
                    // text field fallback with valid body role
                    {bbox: [20, 400, 200, 460], text: 'Paragraph text', translation: '段落正文', role: 'paragraph', align: 'left'},
                    // dropped: primitive, array, missing/invalid bbox, degenerate bbox, missing source, empty translation
                    'bad',
                    ['bad'],
                    {bbox: [0, 0, 10], source: 'x', translation: 'y'},
                    {bbox: [0, 0, Number.NaN, 10], source: 'x', translation: 'y'},
                    {bbox: [200, 200, 100, 300], source: 'inverted', translation: '倒置'},
                    {bbox: [10, 10, 10, 20], source: 'zero-width', translation: '零宽'},
                    {bbox: [10, 10, 50, 50], source: '   ', translation: '空原文'},
                    {bbox: [10, 10, 50, 50], source: 42, translation: '非字符'},
                    {bbox: [10, 10, 50, 50], source: 'Missing trans', translation: '   '},
                ],
            }),
            '```',
        ].join('\n');

        const parsed = parseVisionResponse(raw);
        expect(parsed.droppedCount).toBe(10);
        expect(parsed.regions).toEqual([
            {
                bbox: [0, 10, 1000, 96],
                source: 'Hello World\nLine 2',
                translation: '你好 世界\n第二行',
                role: 'heading',
                align: 'center',
                skipRender: false,
            },
            {
                bbox: [10, 120, 180, 200],
                source: 'BINANCE',
                translation: 'BINANCE',
                role: 'logo',
                align: 'left',
                skipRender: true,
            },
            {
                bbox: [200, 120, 380, 200],
                source: 'ACME',
                translation: '爱克米',
                role: 'logo',
                align: 'right',
                skipRender: false,
            },
            {
                bbox: [20, 300, 200, 360],
                source: 'Label',
                translation: '标签',
                role: 'body',
                align: 'left',
                skipRender: false,
            },
            {
                bbox: [500, 300, 680, 360],
                source: 'Label',
                translation: '标签',
                role: 'body',
                align: 'left',
                skipRender: false,
            },
            {
                bbox: [20, 400, 200, 460],
                source: 'Paragraph text',
                translation: '段落正文',
                role: 'body',
                align: 'left',
                skipRender: false,
            },
        ]);
    });

    it('supports transcribe mode and bare array JSON payloads', () => {
        const parsed = parseVisionResponse(
            JSON.stringify([{bbox: [10, 20, 300, 80], text: 'Hello', role: 'caption', align: 'right'}]),
            {mode: 'transcribe'},
        );
        expect(parsed).toEqual({
            droppedCount: 0,
            regions: [
                {
                    bbox: [10, 20, 300, 80],
                    source: 'Hello',
                    translation: '',
                    role: 'caption',
                    align: 'right',
                    skipRender: false,
                },
            ],
        });
    });

    it('throws clear errors for missing JSON, malformed JSON, and missing regions array', () => {
        expect(() => parseVisionResponse('plain text only')).toThrow('AI 视觉响应不是有效的 JSON');
        expect(() => parseVisionResponse('null')).toThrow('AI 视觉响应不是有效的 JSON');
        expect(() => parseVisionResponse('{bad json}')).toThrow('AI 视觉响应 JSON 解析失败');
        expect(() => parseVisionResponse('{"foo":1}')).toThrow('AI 视觉响应缺少有效的 regions 数组');
        expect(() => parseVisionResponse('{"regions":"nope"}')).toThrow('AI 视觉响应缺少有效的 regions 数组');
    });

    it('scales normalized boxes to pixel coordinates and rejects invalid sizes or boxes', () => {
        expect(scaleNormalizedBox([0, 0, 1000, 1000], 1530, 1822)).toEqual({x0: 0, y0: 0, x1: 1530, y1: 1822});
        expect(scaleNormalizedBox([100, 250, 500, 750], 1000, 2000)).toEqual({x0: 100, y0: 500, x1: 500, y1: 1500});
        // Ultra-narrow valid normalized box collapses after rounding -> still guarantees >= 1px width & height
        expect(scaleNormalizedBox([999, 999, 999.1, 999.1], 10, 10)).toEqual({x0: 9, y0: 9, x1: 10, y1: 10});
        expect(scaleNormalizedBox([100, 100, 100.1, 100.1], 10, 10)).toEqual({x0: 1, y0: 1, x1: 2, y1: 2});

        expect(() => scaleNormalizedBox([0, 0, 100, 100], 0, 100)).toThrow(RangeError);
        expect(() => scaleNormalizedBox([0, 0, 100, 100], 100, Number.NaN)).toThrow(RangeError);
        expect(() => scaleNormalizedBox([500, 10, 400, 50], 100, 100)).toThrow(RangeError);
        expect(() => scaleNormalizedBox([10, 500, 50, 500], 100, 100)).toThrow(RangeError);
    });
});

describe('cloud/visionEngine', () => {
    it('builds deterministic content hashes and composite cache keys', () => {
        const h1 = computeVisionImageHash(SAMPLE_IMAGE);
        const h2 = computeVisionImageHash(SAMPLE_IMAGE);
        const h3 = computeVisionImageHash(DOWNSCALED_IMAGE);
        expect(h1).toBe(h2);
        expect(h1).not.toBe(h3);

        const k1 = buildVisionCacheKey({imageHash: h1, targetLang: 'zh-Hans', service: 'openai', model: 'gpt-4.1-mini'});
        const k2 = buildVisionCacheKey({imageHash: h1, targetLang: 'ja', service: 'openai', model: 'gpt-4.1-mini'});
        const k3 = buildVisionCacheKey({imageHash: h1, targetLang: 'zh-Hans', service: 'openai', model: 'gpt-4.1-mini', mode: 'transcribe'});
        const k4 = buildVisionCacheKey({imageHash: h1, targetLang: 'zh-Hans', service: 'openai', model: 'gpt-4.1-mini', profile: 'manga'});
        const k5 = buildVisionCacheKey({imageHash: h1, targetLang: 'zh-Hans', service: 'openai', model: 'gpt-4.1-mini', sourceLanguage: 'ja'});
        const k6 = buildVisionCacheKey({imageHash: h1, targetLang: 'zh-Hans', service: 'openai', model: 'gpt-4.1-mini', glossaryHash: 'g1'});
        const kBlank = buildVisionCacheKey({imageHash: h1, targetLang: 'zh-Hans', service: 'openai', model: 'gpt-4.1-mini', sourceLanguage: '  ', glossaryHash: '  '});
        expect(k1).toContain('fr-vision:v1:translate:openai:gpt-4.1-mini:zh-Hans:');
        expect(k1).toBe(kBlank);
        expect(k1).not.toBe(k2);
        expect(k1).not.toBe(k3);
        expect(k1).not.toBe(k4);
        expect(k1).not.toBe(k5);
        expect(k1).not.toBe(k6);
    });

    it('sends 1-RTT request with privacy consent, prompt overrides, thinkingOverride=false, downscaled image, and caches result', async () => {
        const store = new Map<string, VisionCacheEntry>();
        const cache: VisionCachePort = {
            get: vi.fn((key) => store.get(key)),
            set: vi.fn((key, entry) => { store.set(key, entry); }),
        };
        const encodeImage = vi.fn(async () => ({dataUrl: DOWNSCALED_IMAGE, width: 1536, height: 1024}));
        let capturedRequest: TranslationRequestMessage | undefined;
        const translateWithImage = vi.fn(async (request: TranslationRequestMessage) => {
            capturedRequest = request;
            return JSON.stringify({
                regions: [
                    {bbox: [100, 200, 600, 300], source: 'Hello', translation: '你好', role: 'heading', align: 'center'},
                ],
            });
        });

        const engine = createUnifiedVisionEngine({
            getConfig: () => createTestConfig(),
            translateWithImage,
            encodeImage,
            cache,
        });
        expect(engine.isVisionReady()).toBe(true);

        const controller = new AbortController();
        const first = await engine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            profile: 'document',
            width: 3000,
            height: 2000,
            pageTitle: 'Spec Sheet',
            imgAlt: 'Diagram',
            figcaption: 'Cap',
            surroundingContext: 'Surrounding',
            glossary: [{source: 'Spec', target: '规格'}],
            allowPrivacyImageInput: true,
            signal: controller.signal,
            timeoutMs: 12_000,
            requestId: 'req-1',
        });

        expect(encodeImage).toHaveBeenCalledWith(
            SAMPLE_IMAGE,
            {maxSide: DEFAULT_VISION_MAX_SIDE, quality: DEFAULT_VISION_JPEG_QUALITY, mimeType: 'image/jpeg'},
            controller.signal,
        );
        expect(translateWithImage).toHaveBeenCalledTimes(1);
        expect(capturedRequest).toBeDefined();
        expect(isPrivacyImageInputAllowed(capturedRequest)).toBe(true);
        expect(getTranslationImageInput(capturedRequest)).toBe(DOWNSCALED_IMAGE);
        expect(capturedRequest?.thinkingOverride).toBe(false);
        expect(capturedRequest?.useCache).toBe(false);
        expect(capturedRequest?.requestTimeoutMs).toBe(12_000);
        expect((capturedRequest as unknown as Record<symbol, unknown>)[TRANSLATION_REMAINING_BUDGET]).toBe(true);
        expect(getTranslationRequestControl(capturedRequest)?.ownershipKey).toBe('image-vision:req-1');
        expect(getTranslationRequestControl(capturedRequest)?.signal).toBe(controller.signal);

        const attachedConfig = requireTranslationProviderConfig(capturedRequest);
        expect(attachedConfig.system_role.openai).toContain('multimodal OCR and translation engine');
        expect(attachedConfig.system_role.openai).not.toContain('OLD TEXT TRANSLATION');
        expect(attachedConfig.user_role.openai).toContain('{{origin}}');
        expect(attachedConfig.privacyProtection?.enabled).toBe(true);

        expect(first.cached).toBe(false);
        expect(first.scaledRegions?.[0]?.pixelBbox).toEqual({x0: 300, y0: 400, x1: 1800, y1: 600});
        expect(cache.set).toHaveBeenCalledTimes(1);

        // Second call hits cache with matching profile/sourceLanguage/glossary and scales using requested dimensions
        const second = await engine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            profile: 'document',
            glossary: [{source: 'Spec', target: '规格'}],
            width: 1000,
            height: 1000,
            requestId: 'req-2',
        });
        expect(second.cached).toBe(true);
        expect(second.scaledRegions?.[0]?.pixelBbox).toEqual({x0: 100, y0: 200, x1: 600, y1: 300});
        expect(encodeImage).toHaveBeenCalledTimes(1);
        expect(translateWithImage).toHaveBeenCalledTimes(1);

        // Cache hit without dimensions omits scaledRegions; mismatched profile/glossary misses cache
        const hitNoDims = await engine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            profile: 'document',
            glossary: [{source: 'Spec', target: '规格'}],
            requestId: 'req-3',
        });
        expect(hitNoDims.cached).toBe(true);
        expect(hitNoDims.scaledRegions).toBeUndefined();

        const blankGlossaryMiss = await engine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            profile: 'document',
            glossary: [{source: '  ', target: '  '}],
            bypassCache: true,
            requestId: 'req-blank-glossary',
        });
        expect(blankGlossaryMiss.cached).toBe(false);
        expect(blankGlossaryMiss.cacheKey).not.toBe(first.cacheKey);

        const bypassed = await engine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            profile: 'document',
            glossary: [{source: 'Spec', target: '规格'}],
            bypassCache: true,
            requestId: 'req-4',
        });
        expect(bypassed.cached).toBe(false);
        expect(bypassed.scaledRegions?.[0]?.pixelBbox).toEqual({x0: 154, y0: 205, x1: 922, y1: 307});
        expect(translateWithImage).toHaveBeenCalledTimes(3);
    });

    it('respects missing privacy consent, transcribe mode, explicit overrides, default timeout, and no-encoder/no-cache paths', async () => {
        const snapshot = createTestConfig({
            to: '   ',
            modelVision: {deepseek: {'deepseek-v4-pro': true}},
        });
        let capturedRequest: TranslationRequestMessage | undefined;
        const translateWithImage = vi.fn(async (request: TranslationRequestMessage) => {
            capturedRequest = request;
            return JSON.stringify({regions: [{bbox: [0, 0, 500, 500], source: 'Verbatim'}]});
        });

        const engine = createUnifiedVisionEngine({
            getConfig: () => snapshot,
            getService: () => 'deepseek',
            getModel: () => 'deepseek-v4-pro',
            getModelVisionOverrides: () => ({deepseek: {'deepseek-v4-pro': true}}),
            translateWithImage,
        });
        expect(engine.isVisionReady()).toBe(true);

        const result = await engine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            mode: 'transcribe',
            imageHash: 'explicit-hash',
            requestId: 'req-transcribe',
        });
        expect(result.mode).toBe('transcribe');
        expect(result.service).toBe('deepseek');
        expect(result.model).toBe('deepseek-v4-pro');
        expect(result.cacheKey).toContain(':transcribe:deepseek:deepseek-v4-pro:zh-Hans:explicit-hash');
        expect(result.scaledRegions).toBeUndefined();
        expect(isPrivacyImageInputAllowed(capturedRequest)).toBe(false);
        expect(capturedRequest?.requestTimeoutMs).toBe(DEFAULT_VISION_TIMEOUT_MS);
        expect(getTranslationImageInput(capturedRequest)).toBe(SAMPLE_IMAGE);
        expect(requireTranslationProviderConfig(capturedRequest).system_role.deepseek).toContain('WITHOUT translating');
    });

    it('reuses already-frozen snapshots without rebuilding unnecessarily', async () => {
        const {createTranslationProviderConfigSnapshot} = await import('@/src/services/translation/requestSnapshot');
        const frozen = createTranslationProviderConfigSnapshot(createTestConfig());
        const engine = createUnifiedVisionEngine({
            getConfig: () => frozen,
            translateWithImage: async () => '{"regions":[]}',
        });
        const res = await engine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'auto',
            requestId: 'req-frozen',
        });
        expect(res.regions).toEqual([]);
        expect(res.cached).toBe(false);
    });

    it('rejects unsupported models, empty/non-string responses, malformed JSON, and aborted requests', async () => {
        const unsupportedEngine = createUnifiedVisionEngine({
            getConfig: () => createTestConfig({service: 'deepseek'}),
            translateWithImage: vi.fn(),
        });
        expect(unsupportedEngine.isVisionReady()).toBe(false);
        await expect(unsupportedEngine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            requestId: 'req-unsupported',
        })).rejects.toThrow('不支持 AI 视觉识图');

        const emptyEngine = createUnifiedVisionEngine({
            getConfig: () => createTestConfig(),
            translateWithImage: async () => '   ',
        });
        await expect(emptyEngine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            requestId: 'req-empty',
        })).rejects.toThrow('未返回有效文本');

        const arrayEngine = createUnifiedVisionEngine({
            getConfig: () => createTestConfig(),
            translateWithImage: async () => ['not-a-string'],
        });
        await expect(arrayEngine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            requestId: 'req-array',
        })).rejects.toThrow('未返回有效文本');

        const badJsonEngine = createUnifiedVisionEngine({
            getConfig: () => createTestConfig(),
            translateWithImage: async () => 'sorry cannot read',
        });
        await expect(badJsonEngine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            requestId: 'req-bad-json',
        })).rejects.toThrow('AI 视觉响应不是有效的 JSON');

        const preAborted = new AbortController();
        preAborted.abort();
        await expect(emptyEngine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            signal: preAborted.signal,
            requestId: 'req-pre-abort',
        })).rejects.toMatchObject({name: 'AbortError'});
    });
});

describe('cloud/hybridRouter', () => {
    const base = {
        mode: 'hybrid' as const,
        visionReady: true,
        privacyAllowed: true,
        sourceLanguage: 'en',
        targetLanguage: 'zh-Hans',
        wasmThreads: 4,
        crossOriginIsolated: true,
    };

    it('honors explicit paddle/vision modes and readiness/privacy gates', () => {
        expect(routeImageTranslationTier({...base, mode: 'paddle'})).toEqual({tier: 'local', reason: 'mode-paddle'});
        expect(routeImageTranslationTier({...base, mode: 'vision'})).toEqual({tier: 'vision', reason: 'mode-vision'});
        expect(routeImageTranslationTier({...base, mode: 'vision', visionReady: false})).toEqual({tier: 'local', reason: 'vision-unavailable'});
        expect(routeImageTranslationTier({...base, mode: 'hybrid', visionReady: false})).toEqual({tier: 'local', reason: 'vision-unavailable'});
        expect(routeImageTranslationTier({...base, mode: 'vision', privacyAllowed: false})).toEqual({tier: 'local', reason: 'privacy-blocked'});
        expect(routeImageTranslationTier({...base, mode: 'hybrid', privacyAllowed: false})).toEqual({tier: 'local', reason: 'privacy-blocked'});
    });

    it('routes unsupported local scripts (ko/ru/ar/he) to vision', () => {
        for (const lang of ['ko', 'ru', 'ar', 'he', 'iw', 'KO-kr']) {
            expect(routeImageTranslationTier({...base, sourceLanguage: lang})).toEqual({
                tier: 'vision',
                reason: 'unsupported-local-script',
            });
        }
    });

    it('routes low-confidence OCR fallback and complexity hints to vision', () => {
        expect(DEFAULT_LOW_CONFIDENCE_THRESHOLD).toBe(0.72);
        expect(routeImageTranslationTier({...base, complexity: {lowConfidenceOcr: true}})).toEqual({
            tier: 'vision',
            reason: 'low-confidence-fallback',
        });
        expect(routeImageTranslationTier({...base, complexity: {ocrConfidence: 0.65}})).toEqual({
            tier: 'vision',
            reason: 'low-confidence-fallback',
        });
        expect(routeImageTranslationTier({...base, complexity: {ocrConfidence: 0.8}, lowConfidenceThreshold: 0.85})).toEqual({
            tier: 'vision',
            reason: 'low-confidence-fallback',
        });
        expect(routeImageTranslationTier({...base, complexity: {ocrConfidence: 0.9}})).toEqual({
            tier: 'local',
            reason: 'local-default',
        });
        expect(routeImageTranslationTier({...base, complexity: {denseDocument: true}})).toEqual({
            tier: 'vision',
            reason: 'dense-document',
        });
        expect(routeImageTranslationTier({...base, complexity: {isDiagram: true}})).toEqual({
            tier: 'vision',
            reason: 'diagram',
        });
        expect(routeImageTranslationTier({...base, complexity: {logoHeavy: true}})).toEqual({
            tier: 'vision',
            reason: 'logo-heavy',
        });
    });

    it('routes single-thread constrained runtimes (e.g. Firefox) to vision and keeps capable devices local', () => {
        expect(routeImageTranslationTier({...base, wasmThreads: 1})).toEqual({
            tier: 'vision',
            reason: 'thread-constrained',
        });
        expect(routeImageTranslationTier({...base, crossOriginIsolated: false})).toEqual({
            tier: 'vision',
            reason: 'thread-constrained',
        });
        // Omitting wasmThreads/crossOriginIsolated falls back to localWasmThreads() (1 in non-COI test host)
        expect(routeImageTranslationTier({
            mode: 'hybrid',
            visionReady: true,
            privacyAllowed: true,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
        })).toEqual({
            tier: 'vision',
            reason: 'thread-constrained',
        });
        expect(routeImageTranslationTier(base)).toEqual({
            tier: 'local',
            reason: 'local-default',
        });
    });

    it('routes hybrid-b when local anchor boxes exist with low-confidence, dense, diagram, or >=40 region signals', () => {
        expect(DEFAULT_HYBRID_B_REGION_THRESHOLD).toBe(40);
        expect(routeImageTranslationTier({
            ...base,
            complexity: {hasAnchorBoxes: true, lowConfidenceOcr: true},
        })).toEqual({tier: 'hybrid-b', reason: 'low-confidence-fallback'});
        expect(routeImageTranslationTier({
            ...base,
            complexity: {regionCount: 5, ocrConfidence: 0.4},
        })).toEqual({tier: 'hybrid-b', reason: 'low-confidence-fallback'});
        expect(routeImageTranslationTier({
            ...base,
            complexity: {hasAnchorBoxes: true, denseDocument: true},
        })).toEqual({tier: 'hybrid-b', reason: 'dense-document'});
        expect(routeImageTranslationTier({
            ...base,
            complexity: {hasAnchorBoxes: true, isDiagram: true},
        })).toEqual({tier: 'hybrid-b', reason: 'diagram'});
        expect(routeImageTranslationTier({
            ...base,
            complexity: {regionCount: 40},
        })).toEqual({tier: 'hybrid-b', reason: 'dense-regions'});
        // Few anchors with no complexity hints stay local
        expect(routeImageTranslationTier({
            ...base,
            complexity: {regionCount: 3},
        })).toEqual({tier: 'local', reason: 'local-default'});
        // Non-finite regionCount is ignored
        expect(routeImageTranslationTier({
            ...base,
            complexity: {regionCount: Number.NaN, denseDocument: true},
        })).toEqual({tier: 'vision', reason: 'dense-document'});
        // Unsupported scripts still route to end-to-end vision even when anchors are flagged
        expect(routeImageTranslationTier({
            ...base,
            sourceLanguage: 'ko',
            complexity: {hasAnchorBoxes: true, denseDocument: true},
        })).toEqual({tier: 'vision', reason: 'unsupported-local-script'});
    });
});

describe('Hybrid-B anchored SoM prompts and visionEngine grounding', () => {
    it('builds normalized and pixel anchored SoM prompts with anchorIndex rules', () => {
        const normalized = buildVisionTranslatePrompt({
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            anchorBoxes: [
                {x0: 100, y0: 200, x1: 500, y1: 400},
                {x0: 600, y0: 200, x1: 900, y1: 300},
            ],
            imageWidth: 1000,
            imageHeight: 1000,
        });
        expect(normalized.systemPrompt).toContain('"anchorIndex":0');
        expect(normalized.systemPrompt).toContain('Ground every translation to the provided numbered anchor boxes');
        expect(normalized.userPrompt).toContain('each numbered anchor box');
        expect(normalized.origin).toContain('Anchor boxes (normalized [0..1000] [x0,y0,x1,y1]):');
        expect(normalized.origin).toContain('#0: [100,200,500,400]');
        expect(normalized.origin).toContain('#1: [600,200,900,300]');

        const pixel = buildVisionTranslatePrompt({
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            anchorBoxes: [{x0: 12.4, y0: 24.6, x1: 120.2, y1: 60.8}],
        });
        expect(pixel.origin).toContain('Anchor boxes (pixel [x0,y0,x1,y1]):');
        expect(pixel.origin).toContain('#0: [12,25,120,61]');
    });

    it('isolates cache keys by anchorHash and snaps anchorIndex responses onto exact pixel boxes', async () => {
        const store = new Map<string, VisionCacheEntry>();
        const cache: VisionCachePort = {
            get: key => store.get(key),
            set: (key, entry) => { store.set(key, entry); },
        };
        const anchors = [
            {x0: 100, y0: 200, x1: 500, y1: 300},
            {x0: 100, y0: 400, x1: 100.1, y1: 400.1},
        ];
        const kNoAnchor = buildVisionCacheKey({imageHash: 'h', targetLang: 'zh-Hans', service: 'openai', model: 'gpt-4.1-mini'});
        const kAnchor = buildVisionCacheKey({imageHash: 'h', targetLang: 'zh-Hans', service: 'openai', model: 'gpt-4.1-mini', anchorHash: 'a1'});
        expect(kAnchor).toBe(`${kNoAnchor}:a1`);

        let response = JSON.stringify({
            regions: [
                {anchorIndex: 0, source: 'Hello', translation: '你好', role: 'body', align: 'left'},
                {anchorIndex: 0, text: 'Hello fallback', translation: '你好2', role: 'body', align: 'left'},
                {anchorIndex: 1, source: 'Tiny', translation: '小', role: 'label', align: 'center'},
                {anchorIndex: 99, bbox: [10, 10, 200, 100], source: 'Extra', translation: '额外', role: 'body', align: 'left'},
                {anchorIndex: 0, source: '   ', translation: '空'},
                null,
                'invalid',
            ],
        });
        const translateWithImage = vi.fn(async () => response);
        const engine = createUnifiedVisionEngine({
            getConfig: () => createTestConfig(),
            translateWithImage,
            cache,
        });

        const first = await engine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            width: 1000,
            height: 1000,
            anchorBoxes: anchors,
            requestId: 'hb-1',
        });
        expect(first.cacheKey).toContain(kNoAnchor.split(':').slice(-1)[0]);
        expect(first.cacheKey).not.toBe(kNoAnchor);
        expect(first.scaledRegions?.[0]?.pixelBbox).toEqual({x0: 100, y0: 200, x1: 500, y1: 300});
        expect(first.scaledRegions?.some(r => r.pixelBbox.x0 === 100 && r.pixelBbox.x1 === 100.1)).toBe(true);
        expect(first.scaledRegions?.some(r => r.source === 'Extra')).toBe(true);

        // No dimensions: falls back to max anchor coords for normalization while preserving exact pixelBbox
        response = JSON.stringify([{anchorIndex: 0, source: 'Solo', translation: '单', role: 'body', align: 'left'}]);
        const noDims = await engine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            anchorBoxes: [{x0: 20, y0: 30, x1: 200, y1: 120}],
            bypassCache: true,
            requestId: 'hb-nodims',
        });
        expect(noDims.scaledRegions?.[0]?.pixelBbox).toEqual({x0: 20, y0: 30, x1: 200, y1: 120});

        // Malformed / non-JSON / missing regions responses delegate to canonical parseVisionResponse errors
        for (const [badRaw, errMsg] of [
            ['no json', 'AI 视觉响应不是有效的 JSON'],
            ['{bad}', 'AI 视觉响应 JSON 解析失败'],
            ['{"other":1}', 'AI 视觉响应缺少有效的 regions 数组'],
        ] as const) {
            response = badRaw;
            await expect(engine.translate(SAMPLE_IMAGE, {
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                anchorBoxes: anchors,
                bypassCache: true,
                requestId: 'hb-bad',
            })).rejects.toThrow(errMsg);
        }

        // mode='transcribe' ignores anchorBoxes
        response = JSON.stringify({regions: [{bbox: [0, 0, 100, 100], source: 'Raw'}]});
        const transcribe = await engine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            mode: 'transcribe',
            anchorBoxes: anchors,
            requestId: 'hb-transcribe',
        });
        expect(transcribe.mode).toBe('transcribe');
        expect(transcribe.cacheKey.split(':')).toHaveLength(10);
    });

    it('normalizes Hybrid-B anchors against sourceWidth/sourceHeight when upload is downscaled and guards mixed unanchored without dimensions', async () => {
        const downscaledEngine = createUnifiedVisionEngine({
            getConfig: () => createTestConfig(),
            encodeImage: async () => ({
                dataUrl: DOWNSCALED_IMAGE,
                width: 1536,
                height: 1024,
                sourceWidth: 3000,
                sourceHeight: 2000,
            }),
            translateWithImage: vi.fn(async () => JSON.stringify({
                regions: [{anchorIndex: 0, source: 'Right', translation: '右侧', role: 'body', align: 'left'}],
            })),
        });
        const large = await downscaledEngine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            anchorBoxes: [{x0: 2000, y0: 400, x1: 2800, y1: 600}],
            requestId: 'hb-source-dims',
        });
        expect(large.regions).toHaveLength(1);
        expect(large.regions[0]?.bbox).toEqual([667, 200, 933, 300]);
        expect(large.scaledRegions?.[0]?.pixelBbox).toEqual({x0: 2000, y0: 400, x1: 2800, y1: 600});

        const mixedNoDimsEngine = createUnifiedVisionEngine({
            getConfig: () => createTestConfig(),
            translateWithImage: vi.fn(async () => JSON.stringify({
                regions: [
                    {anchorIndex: 0, source: 'Anchored', translation: '锚定', role: 'body', align: 'left'},
                    {bbox: [10, 20, 300, 120], source: 'Extra', translation: '额外', role: 'body', align: 'left'},
                ],
            })),
        });
        const mixed = await mixedNoDimsEngine.translate(SAMPLE_IMAGE, {
            sourceLanguage: 'en',
            anchorBoxes: [{x0: 20, y0: 30, x1: 200, y1: 120}],
            requestId: 'hb-mixed-nodims',
        });
        expect(mixed.regions).toHaveLength(2);
        expect(mixed.scaledRegions).toBeUndefined();
    });

    it('skips prose braces before valid regions JSON, preserves writingMode, and skips caching 100%-dropped responses', async () => {
        const prose = 'Format {x0, y0, x1, y1} as follows:\n{"note":"ignored"}\n{"regions":[{"bbox":[10,20,200,80],"source":"縦","translation":"竖","role":"body","align":"left","writingMode":"vertical"},{"bbox":[300,20,500,80],"source":"横","translation":"横","role":"body","align":"left","writingMode":"invalid"}]}';
        const parsed = parseVisionResponse(prose, {mode: 'translate'});
        expect(parsed.regions).toHaveLength(2);
        expect(parsed.regions[0]?.writingMode).toBe('vertical');
        expect(parsed.regions[1]?.writingMode).toBeUndefined();
        expect(buildVisionTranslatePrompt({sourceLanguage: 'ja', targetLanguage: 'zh-Hans', profile: 'manga'}).systemPrompt)
            .toContain('"writingMode":"horizontal|vertical"');

        const setSpy = vi.fn();
        const cache: VisionCachePort = {get: () => undefined, set: setSpy};
        const dropAllEngine = createUnifiedVisionEngine({
            getConfig: () => createTestConfig(),
            cache,
            translateWithImage: vi.fn(async () => JSON.stringify({
                regions: [{bbox: [100, 100, 50, 50], source: 'Broken', translation: '坏'}],
            })),
        });
        const dropped = await dropAllEngine.translate(SAMPLE_IMAGE, {sourceLanguage: 'en', requestId: 'drop-all'});
        expect(dropped.regions).toHaveLength(0);
        expect(dropped.droppedCount).toBe(1);
        expect(setSpy).not.toHaveBeenCalled();

        const genuinelyEmptyEngine = createUnifiedVisionEngine({
            getConfig: () => createTestConfig(),
            cache,
            translateWithImage: vi.fn(async () => JSON.stringify({regions: []})),
        });
        const empty = await genuinelyEmptyEngine.translate(SAMPLE_IMAGE, {sourceLanguage: 'en', requestId: 'empty-ok'});
        expect(empty.regions).toHaveLength(0);
        expect(empty.droppedCount).toBe(0);
        expect(setSpy).toHaveBeenCalledOnce();
    });

    it('scales fractional [0..1] unit-normalized bboxes, rejects inverted unit boxes, and exposes VisionUnlocalizedResponseError lines', () => {
        const parsed = parseVisionResponse(JSON.stringify({
            regions: [
                {bbox: [0.1, 0.2, 0.5, 0.6], source: 'Unit', translation: '单位坐标', role: 'body', align: 'left'},
                {bbox: [0, 0, 0.5, 0.5], source: 'Origin', translation: '原点框', role: 'label', align: 'center'},
                {bbox: [0.6, 0.2, 0.1, 0.6], source: 'Inverted', translation: '倒置框', role: 'body', align: 'left'},
            ],
        }));
        expect(parsed.droppedCount).toBe(1);
        expect(parsed.regions.map(region => region.bbox)).toEqual([
            [100, 200, 500, 600],
            [0, 0, 500, 500],
        ]);

        let caught: unknown;
        try {
            parseVisionResponse('```text\n第一句译文\n\n第二句译文\n```\nnull\n123');
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(VisionUnlocalizedResponseError);
        expect((caught as Error).message).toBe('AI 视觉响应不是有效的 JSON');
        expect(extractUnlocalizedVisionLines((caught as VisionUnlocalizedResponseError).rawText)).toEqual([
            '第一句译文',
            '第二句译文',
        ]);
        expect(extractUnlocalizedVisionLines(null as unknown as string)).toEqual([]);
        expect(extractUnlocalizedVisionLines('  null \n true \n 42 ')).toEqual([]);
    });
});
