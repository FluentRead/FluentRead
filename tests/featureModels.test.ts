import {describe, expect, it, vi} from 'vitest';
import {ref} from 'vue';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {currentModelIds, customModelString, services} from '@/src/core/config/catalog';
import {extractConfigCredentials} from '@/src/core/config/credentials';
import {dropCredentialsForChangedDestinations} from '@/src/core/config/credentialBinding';
import {
    classifyProviderModelSuitability,
    getAvailableServiceModels,
    isFeatureModelOverrideService,
    MAX_DISCOVERED_MODELS_PER_PROVIDER,
    normalizeDiscoveredModels,
    normalizeFeatureModels,
    normalizeModelIdentifierValue,
    rankProviderCatalogModels,
    supportsProviderModelCatalog,
} from '@/src/core/config/featureModels';
import {
    featureServiceDefinitions,
    getFeatureModel,
    getFeatureModelById,
    getFeatureModelOverride,
    getFeatureModelOverrideById,
    setFeatureModelOverride,
    setFeatureService,
    supportsFeatureModelSelection,
} from '@/src/core/config/featureServices';
import {removeConfiguredModel} from '@/src/core/config/modelEditing';
import {resolveAreaRecognitionRoute} from '@/src/core/config/vision';
import {prepareAreaTextTranslation, prepareAreaVisionRecognition} from '@/src/features/area-translation/services/textTranslation';
import {translateImageTexts} from '@/src/features/image-translation/background/imageTextTranslator';
import {useServiceModelOptions} from '@/src/features/settings/ui/services/modelOptions';
import {getVideoTranslationConfigFingerprint} from '@/src/features/video-subtitle/content/subtitleLogic';

const feature = (id: string) => featureServiceDefinitions.find(item => item.id === id)!;

describe('core featureModels helpers & catalog ranking', () => {
    it('normalizes model identifiers and validates feature override service eligibility', () => {
        expect(normalizeModelIdentifierValue('  gemini-4-neon  ')).toBe('gemini-4-neon');
        expect(normalizeModelIdentifierValue('')).toBe('');
        expect(normalizeModelIdentifierValue('   ')).toBe('');
        expect(normalizeModelIdentifierValue(customModelString)).toBe('');
        expect(normalizeModelIdentifierValue(42)).toBe('');

        expect(isFeatureModelOverrideService(services.gemini)).toBe(true);
        expect(isFeatureModelOverrideService('custom:work')).toBe(true);
        expect(isFeatureModelOverrideService('')).toBe(false);
        expect(isFeatureModelOverrideService(services.microsoft)).toBe(false);
        expect(isFeatureModelOverrideService(services.localTranslation)).toBe(false);
        expect(isFeatureModelOverrideService('composite:mix')).toBe(false);
    });

    it('normalizes featureModels and discoveredModels with bounds and supported-service checks', () => {
        const allow = (service: string) => service === services.gemini || service === services.openai || service === 'custom:mine' || service === services.microsoft || service === services.chatgptPlan;
        expect(normalizeFeatureModels(null, allow)).toEqual({});
        expect(normalizeFeatureModels([], allow)).toEqual({});
        expect(normalizeFeatureModels({
            unknownFeature: {gemini: 'gemini-4-neon'},
            hover: 'not-a-record',
            video: {
                gemini: ' gemini-4-neon ',
                microsoft: 'ignored-machine',
                gone: 'ignored-unsupported',
                openai: customModelString,
            },
            selection: {openai: '   '},
        }, allow)).toEqual({
            video: {gemini: 'gemini-4-neon'},
        });

        expect(normalizeDiscoveredModels(null, allow)).toEqual({});
        const oversized = Array.from({length: MAX_DISCOVERED_MODELS_PER_PROVIDER + 10}, (_, index) => `model-${index}`);
        const normalizedDiscovered = normalizeDiscoveredModels({
            gemini: ['gemini-4-hydrogen', 'gemini-4-hydrogen', '', customModelString, 'gemini-4-neon'],
            openai: oversized,
            chatgptPlan: ['account-only'],
            microsoft: ['mt-only'],
            gone: ['missing'],
            'custom:mine': 'not-an-array',
        }, allow);
        expect(normalizedDiscovered.gemini).toEqual(['gemini-4-hydrogen', 'gemini-4-neon']);
        expect(normalizedDiscovered.openai).toHaveLength(MAX_DISCOVERED_MODELS_PER_PROVIDER);
        expect(normalizedDiscovered.chatgptPlan).toBeUndefined();
        expect(normalizedDiscovered.microsoft).toBeUndefined();
        expect(normalizedDiscovered['custom:mine']).toBeUndefined();
        expect(normalizeDiscoveredModels({gemini: ['']}, allow)).toEqual({});
    });

    it('merges built-in presets, discovered catalog, manual custom models, and active selections', () => {
        const config = new Config();
        config.customOpenAIProviders = [{id: 'custom:mine', name: 'Mine', endpoint: 'https://example.test/v1', models: ['manual-1']}];
        config.discoveredModels = {
            gemini: ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-3.5-flash-lite'],
            'custom:mine': ['manual-1', 'discovered-1'],
        };
        config.customModels = {gemini: ['gemini-4-neon', 'manual-gemini']};
        config.model.gemini = customModelString;
        config.customModel.gemini = 'active-custom';
        config.model.chatgptPlan = 'account-gpt';

        expect(getAvailableServiceModels(config, '')).toEqual([]);
        expect(getAvailableServiceModels({}, 'unknown-service', ['fallback-model'])).toEqual(['fallback-model']);
        expect(getAvailableServiceModels(config, 'custom:mine', ['extra-custom'])).toEqual([
            'manual-1', 'discovered-1', 'extra-custom',
        ]);
        expect(getAvailableServiceModels(config, services.chatgptPlan, ['extra-plan'])).toEqual([
            'account-gpt', 'extra-plan',
        ]);
        const geminiModels = getAvailableServiceModels(config, services.gemini, ['pinned-model']);
        expect(geminiModels).toContain('gemini-3.5-flash-lite');
        expect(geminiModels).toContain('gemini-4-hydrogen');
        expect(geminiModels).toContain('gemini-4-neon');
        expect(geminiModels).toContain('manual-gemini');
        expect(geminiModels).toContain('active-custom');
        expect(geminiModels).toContain('pinned-model');
        expect(geminiModels.indexOf('gemini-4-hydrogen')).toBeLessThan(geminiModels.indexOf('manual-gemini'));
    });

    it('classifies and ranks text-output translation models ahead of secondary models while excluding non-text models', () => {
        expect(classifyProviderModelSuitability({id: ''})).toBe('excluded');
        expect(classifyProviderModelSuitability({id: 'text-embedding-004', supportedGenerationMethods: ['embedContent']})).toBe('excluded');
        expect(classifyProviderModelSuitability({id: 'gemini-4-hydrogen', supportedGenerationMethods: ['generateContent', 'countTokens']})).toBe('text');
        expect(classifyProviderModelSuitability({id: 'flux-pro', outputModalities: ['image']})).toBe('excluded');
        expect(classifyProviderModelSuitability({id: 'openrouter-text', outputModalities: ['text']})).toBe('text');
        expect(classifyProviderModelSuitability({id: 'bge-large', type: 'embedding'})).toBe('excluded');
        expect(classifyProviderModelSuitability({id: 'gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent']})).toBe('excluded');
        expect(classifyProviderModelSuitability({id: 'gemini-2.5-flash-image-preview', supportedGenerationMethods: ['generateContent']})).toBe('excluded');
        expect(classifyProviderModelSuitability({id: 'gpt-4o-realtime-preview'})).toBe('excluded');
        expect(classifyProviderModelSuitability({id: 'gpt-image-1'})).toBe('excluded');
        expect(classifyProviderModelSuitability({id: 'whisper-1'})).toBe('excluded');
        expect(classifyProviderModelSuitability({id: 'gemini-robotics-er-1.5', supportedGenerationMethods: ['generateContent']})).toBe('other');
        expect(classifyProviderModelSuitability({id: 'learnlm-2.0-flash', supportedGenerationMethods: ['generateContent']})).toBe('other');

        const ranked = rankProviderCatalogModels([
            {id: 'text-embedding-004', supportedGenerationMethods: ['embedContent']},
            {id: 'learnlm-2.0-flash', supportedGenerationMethods: ['generateContent']},
            {id: 'gemini-4-hydrogen', supportedGenerationMethods: ['generateContent']},
            {id: 'gemini-4-hydrogen', supportedGenerationMethods: ['generateContent']},
            {id: 'gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent']},
            {id: 'gemini-4-neon', supportedGenerationMethods: ['generateContent']},
            {id: 'gemini-4-carbon', supportedGenerationMethods: ['generateContent']},
            {id: 'imagen-3.0-generate-002', supportedGenerationMethods: ['predict']},
        ]);
        expect(ranked).toEqual([
            'gemini-4-hydrogen',
            'gemini-4-neon',
            'gemini-4-carbon',
            'learnlm-2.0-flash',
        ]);
    });

    it('identifies services that support model catalog refresh', () => {
        expect(supportsProviderModelCatalog(services.gemini)).toBe(true);
        expect(supportsProviderModelCatalog(services.claude)).toBe(true);
        expect(supportsProviderModelCatalog(services.openai)).toBe(true);
        expect(supportsProviderModelCatalog(services.deepseek)).toBe(true);
        expect(supportsProviderModelCatalog(services.tongyi)).toBe(true);
        expect(supportsProviderModelCatalog(services.ollama)).toBe(true);
        expect(supportsProviderModelCatalog(services.rapidmlx)).toBe(true);
        expect(supportsProviderModelCatalog('custom:gateway')).toBe(true);

        expect(supportsProviderModelCatalog('')).toBe(false);
        expect(supportsProviderModelCatalog('composite:mix')).toBe(false);
        expect(supportsProviderModelCatalog(services.perplexity)).toBe(false);
        expect(supportsProviderModelCatalog(services.microsoft)).toBe(false);
        expect(supportsProviderModelCatalog(services.zhipu)).toBe(false);
        expect(supportsProviderModelCatalog(services.localTranslation)).toBe(false);
        expect(supportsProviderModelCatalog(services.chatgptPlan)).toBe(false);
        expect(supportsProviderModelCatalog(services.huanYuanTranslation)).toBe(false);
    });
});

describe('per-feature model overrides, provider default inheritance, and normalization', () => {
    it('allows pinning a model per feature while preserving it when provider default changes', () => {
        const config = new Config();
        config.service = services.gemini;
        config.model.gemini = customModelString;
        config.customModel.gemini = 'gemini-4-hydrogen';

        expect(supportsFeatureModelSelection(config, feature('video'))).toBe(true);
        expect(supportsFeatureModelSelection(config, feature('hover'))).toBe(true);
        expect(supportsFeatureModelSelection(config, feature('reading'), services.bilibili)).toBe(false);
        expect(supportsFeatureModelSelection(config, feature('video'), services.microsoft)).toBe(false);
        expect(supportsFeatureModelSelection(config, feature('video'), 'composite:pool')).toBe(false);
        expect(supportsFeatureModelSelection(config, feature('video'), '')).toBe(false);

        setFeatureModelOverride(config, feature('video'), 'gemini-4-neon');
        setFeatureModelOverride(config, feature('document'), 'gemini-4-neon');
        setFeatureModelOverride(config, feature('input'), 'gemini-4-carbon');
        setFeatureModelOverride(config, feature('reading'), 'gemini-4-neon');
        setFeatureModelOverride(config, feature('writing'), 'gemini-4-carbon');

        expect(getFeatureModel(config, feature('hover'))).toBe('gemini-4-hydrogen');
        expect(getFeatureModel(config, feature('video'))).toBe('gemini-4-neon');
        expect(getFeatureModel(config, feature('document'))).toBe('gemini-4-neon');
        expect(getFeatureModelById(config, 'video')).toBe('gemini-4-neon');
        expect(getFeatureModelById(config, 'hover')).toBe('gemini-4-hydrogen');
        expect(getFeatureModelById(config, 'input')).toBe('gemini-4-carbon');
        expect(getFeatureModelById(config, 'reading')).toBe('gemini-4-neon');
        expect(getFeatureModelById(config, 'writing')).toBe('gemini-4-carbon');
        expect(getFeatureModelById(config, 'nonexistent' as never)).toBe('');
        expect(getFeatureModelOverrideById(config, 'nonexistent' as never)).toBe('');
        expect(getFeatureModelOverride(config, feature('video'), '')).toBe('');
        expect(getFeatureModelOverrideById(config, 'video', '')).toBe('');
        expect(getFeatureModelOverride(config, feature('reading'), services.bilibili)).toBe('');
        expect(getFeatureModelOverrideById(config, 'reading', services.bilibili)).toBe('');

        // Changing Gemini's provider default updates unpinned features while preserving pinned subtitles & documents.
        config.customModel.gemini = 'gemini-4-argon';
        expect(getFeatureModel(config, feature('hover'))).toBe('gemini-4-argon');
        expect(getFeatureModel(config, feature('video'))).toBe('gemini-4-neon');
        expect(getFeatureModel(config, feature('document'))).toBe('gemini-4-neon');

        // Switching default provider to OpenAI does not leak Gemini model IDs into OpenAI requests.
        config.service = services.openai;
        expect(getFeatureModelOverride(config, feature('video'))).toBe('');
        expect(getFeatureModel(config, feature('video'))).toBe(config.model.openai);

        // Switching back to Gemini restores the Gemini subtitle pin.
        config.service = services.gemini;
        expect(getFeatureModel(config, feature('video'))).toBe('gemini-4-neon');

        // Resetting to "Use provider default" clears the override cleanly.
        setFeatureModelOverride(config, feature('video'), '');
        setFeatureModelOverride(config, feature('document'), '');
        expect(getFeatureModelOverride(config, feature('video'))).toBe('');
        expect(getFeatureModel(config, feature('video'))).toBe('gemini-4-argon');
        expect(getFeatureModelOverride(config, feature('document'))).toBe('');
        expect(getFeatureModel(config, feature('document'))).toBe('gemini-4-argon');
        expect(config.featureModels).toEqual({});
    });

    it('syncs document service changes and mirrors built-in vs custom document models', () => {
        const config = new Config();
        config.service = services.gemini;
        config.model.gemini = customModelString;
        config.customModel.gemini = 'gemini-4-hydrogen';

        setFeatureService(config, feature('document'), services.gemini);
        expect(getFeatureModelOverride(config, feature('document'))).toBe('');
        expect(getFeatureModel(config, feature('document'))).toBe('gemini-4-hydrogen');

        setFeatureModelOverride(config, feature('document'), 'gemini-3.8-flash');
        expect(config.featureModels.document?.gemini).toBe('gemini-3.8-flash');
        expect(config.documentModel.gemini).toBe('gemini-3.8-flash');
        expect(config.documentCustomModel.gemini).toBeUndefined();

        setFeatureModelOverride(config, feature('document'), 'gemini-4-neon');
        expect(config.documentModel.gemini).toBe(customModelString);
        expect(config.documentCustomModel.gemini).toBe('gemini-4-neon');

        setFeatureModelOverride(config, feature('document'), '');
        expect(config.documentModel.gemini).toBe(customModelString);
        expect(config.documentCustomModel.gemini).toBe('gemini-4-hydrogen');

        // Mirroring a non-useModel service or switching document service with an existing pin or empty documentModel.
        setFeatureService(config, feature('document'), services.microsoft);
        setFeatureModelOverride(config, feature('document'), 'unused', services.microsoft);
        setFeatureModelOverride(config, feature('document'), '', services.microsoft);
        config.documentService = services.openai;
        config.documentModel.openai = '';
        delete config.documentCustomModel.openai;
        expect(getFeatureModelOverride(config, feature('document'))).toBe('');
        config.model.openai = 'gpt-6-luna';
        delete config.customModel.openai;
        setFeatureModelOverride(config, feature('document'), 'gpt-6-sol', services.openai);
        setFeatureModelOverride(config, feature('document'), '', services.openai);
        expect(config.documentModel.openai).toBe('gpt-6-luna');
        expect(config.documentCustomModel.openai).toBeUndefined();
        delete config.model.openai;
        setFeatureModelOverride(config, feature('document'), '', services.openai);
        config.documentService = '';
        setFeatureService(config, feature('document'), '');
        config.documentService = services.openai;
        setFeatureModelOverride(config, feature('document'), 'gpt-6-sol', services.openai);
        setFeatureService(config, feature('document'), services.gemini);
        setFeatureService(config, feature('document'), services.openai);
        expect(getFeatureModelOverride(config, feature('document'))).toBe('gpt-6-sol');
        setFeatureService(config, feature('document'), '');
        expect(config.documentService).toBe('');
        // Custom OpenAI document mirror & non-catalog built-in fallback.
        setFeatureModelOverride(config, feature('document'), 'custom-model', 'custom:mine');
        expect(config.documentModel['custom:mine']).toBe('custom-model');
        config.model.unknownModelService = '';
        setFeatureModelOverride(config, feature('document'), 'x', 'unknownModelService');

        // Unsupported reading service + serviceOverride branch for getFeatureModelById.
        expect(supportsFeatureModelSelection(config, feature('writing'), services.microsoft)).toBe(false);
        expect(getFeatureModelById(config, 'reading', services.openai)).toBe(config.model.openai || '');
        expect(getFeatureModelById({service: services.openai, writing: {service: services.gemini, model: ''} as Config['writing'], model: {gemini: 'gemini-4-neon'}}, 'writing')).toBe('gemini-4-neon');
        expect(getFeatureModelById({service: services.openai, harness: {service: '', model: ''} as Config['harness'], model: {openai: 'gpt-6-luna'}}, 'reading', services.openai)).toBe('gpt-6-luna');
        expect(getFeatureModelById({service: services.openai, model: {openai: 'gpt-6-luna'}}, 'writing')).toBe('gpt-6-luna');

        setFeatureModelOverride(config, feature('video'), 'ignored', '');
        expect(config.featureModels.video).toBeUndefined();
    });

    it('roundtrips through normalizeConfig, protects thinking prefs, and updates area/video helpers', () => {
        const normalized = normalizeConfig({
            service: services.gemini,
            discoveredModels: {gemini: ['gemini-4-hydrogen', 'gemini-4-neon']},
            featureModels: {
                video: {gemini: 'gemini-4-neon'},
                area: {gemini: 'gemini-4-argon'},
                hover: {mimo: 'mimo-v2.5-pro'},
            },
            model: {gemini: customModelString},
            customModel: {gemini: 'gemini-4-hydrogen'},
            modelThinking: {gemini: {'gemini-4-neon': 'high', 'gemini-4-hydrogen': 'low'}},
        });
        expect(normalized.discoveredModels.gemini).toEqual(['gemini-4-hydrogen', 'gemini-4-neon']);
        expect(normalized.featureModels.video?.gemini).toBe('gemini-4-neon');
        expect(normalized.featureModels.hover?.mimo).toBe('mimo-v2.6-pro');
        // Discovered model selected as provider default does not duplicate into manual customModels.
        expect(normalized.customModels.gemini).toBeUndefined();
        expect(normalized.modelThinking.gemini?.['gemini-4-neon']).toBe('high');
        expect(normalized.modelThinking.gemini?.['gemini-4-hydrogen']).toBe('low');

        const route = resolveAreaRecognitionRoute({...normalized, areaRecognitionMode: 'prefer-vision'});
        expect(route).toEqual({mode: 'vision', service: services.gemini, model: 'gemini-4-argon'});

        const fp1 = getVideoTranslationConfigFingerprint(normalized);
        setFeatureModelOverride(normalized, feature('video'), 'gemini-4-hydrogen');
        const fp2 = getVideoTranslationConfigFingerprint(normalized);
        expect(fp2).not.toBe(fp1);
    });

    it('cleans up deleted manual custom models from feature overrides unless retained in discoveredModels', () => {
        const config = new Config();
        config.service = services.gemini;
        config.customModels.gemini = ['manual-only', 'also-discovered'];
        config.discoveredModels.gemini = ['also-discovered'];
        setFeatureModelOverride(config, feature('video'), 'manual-only');
        setFeatureModelOverride(config, feature('hover'), 'also-discovered');
        config.featureModels.video = {gemini: 'manual-only', openai: 'gpt-5.4-mini'};
        config.inputBoxTranslationModel = 'manual-only';
        config.harness.model = 'manual-only';
        config.writing.model = 'manual-only';

        removeConfiguredModel(config, services.gemini, 'manual-only', 'gemini-3.5-flash-lite');
        expect(config.featureModels.video).toEqual({openai: 'gpt-5.4-mini'});
        expect(config.inputBoxTranslationModel).toBe('');
        expect(config.harness.model).toBe('');
        expect(config.writing.model).toBe('');

        config.featureModels.area = {gemini: 'manual-only'};
        removeConfiguredModel(config, services.gemini, 'manual-only', 'gemini-3.5-flash-lite');
        expect(config.featureModels.area).toBeUndefined();

        removeConfiguredModel(config, services.gemini, 'also-discovered', 'gemini-3.5-flash-lite');
        expect(config.featureModels.hover?.gemini).toBe('also-discovered');
    });

    it('surfaces discovered models in modelOptions, binds Tongyi feature models, and forwards area/image overrides', async () => {
        const config = new Config();
        config.customOpenAIProviders = [{id: 'custom:1', name: 'Gateway', endpoint: 'https://example.com/v1', models: ['manual-m']}];
        config.discoveredModels = {
            'custom:1': ['manual-m', 'discovered-custom'],
            openai: ['gpt-5.4-mini', 'discovered-openai'],
        };
        config.model['custom:1'] = 'manual-m';
        const configRef = ref(config);
        const serviceRef = ref('custom:1');
        const options = useServiceModelOptions(configRef, serviceRef);
        expect(options.modelOptions.value.map(item => item.value)).toEqual(['manual-m', 'discovered-custom']);
        expect(options.customModelCount.value).toBe(1);
        serviceRef.value = services.openai;
        expect(options.modelOptions.value.some(item => item.value === 'discovered-openai')).toBe(true);

        // Tongyi credential binding considers featureModels overrides across features.
        const current = new Config();
        const next = new Config();
        next.featureModels = {
            hover: {openai: 'gpt-5.4-mini'},
            video: {tongyi: currentModelIds.tongyiTokenPlan},
        };
        const unbound = dropCredentialsForChangedDestinations(
            extractConfigCredentials({token: {tongyi: 'secret-key'}}),
            current,
            next,
        );
        expect(unbound.token.tongyi).toBeUndefined();

        // Area vision recognition & text translation forward featureModels.area overrides.
        const areaConfig = new Config();
        areaConfig.service = services.openai;
        areaConfig.areaTranslationMode = 'standard';
        areaConfig.featureModels = {area: {openai: 'gpt-5.4-nano'}};
        const visionTranslate = vi.fn(async (_request: {modelOverride?: string}) => 'Hello world');
        const runVision = prepareAreaVisionRecognition(
            areaConfig,
            'en',
            'Title',
            async () => ({image: 'data:image/png;base64,AA==', lines: []}),
            visionTranslate,
        );
        await runVision(
            'data:image/png;base64,AA==',
            {left: 0, top: 0, width: 10, height: 10, viewportWidth: 100, viewportHeight: 100},
            {requestId: 'r1', signal: new AbortController().signal, timeoutMs: 5000},
        );
        expect(visionTranslate.mock.calls[0]?.[0].modelOverride).toBe('gpt-5.4-nano');

        const textTranslate = vi.fn(async (_request: {modelOverride?: string}) => '你好世界');
        const runText = prepareAreaTextTranslation(areaConfig, 'en', 'Title', {}, textTranslate);
        const areaResult = await runText(
            {image: 'data:image/png;base64,AA==', lines: [], sourceText: 'Hello world'},
            {requestId: 'r2', signal: new AbortController().signal, timeoutMs: 5000},
        );
        expect(areaResult.model).toBe('gpt-5.4-nano');
        expect(textTranslate.mock.calls[0]?.[0].modelOverride).toBe('gpt-5.4-nano');

        // Image text translator forwards getTranslationModel override into translation requests.
        const imageTranslate = vi.fn(async (_request: {modelOverride?: string}) => '你好');
        const imageResult = await translateImageTexts(
            ['Hello'],
            'Title',
            {
                translateTexts: imageTranslate,
                getTranslationService: () => services.openai,
                getTranslationModel: () => 'gpt-5.4-mini',
                supportsBatchTranslation: () => false,
            },
            {requestId: 'img1', signal: new AbortController().signal, timeoutMs: 5000},
            {type: 'translateImageTexts', texts: ['Hello'], title: 'Title'} as never,
        );
        expect(imageResult.translations).toEqual(['你好']);
        expect(imageTranslate.mock.calls[0]?.[0].modelOverride).toBe('gpt-5.4-mini');
    });
});
