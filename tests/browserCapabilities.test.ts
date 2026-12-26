import {afterEach, describe, expect, it, vi} from 'vitest';
const planBuild = vi.hoisted(() => ({enabled: false}));
vi.mock('@/src/platform/chatgpt-plan/buildMode', () => ({get chatGPTPlanDevelopmentEnabled() {return planBuild.enabled;}}));
import {
    applyRuntimeBrowserConstraints,
    browserBuildTargetFromEnv,
    browserCapabilityBuildMarker,
    browserCapabilities,
    readRuntimeUserAgent,
    resolveBrowserCapabilities,
} from '@/src/platform/browser/capabilities';
import {services} from '@/src/core/config/catalog';
import {
    BROWSER_TRANSLATOR_UNAVAILABLE_MESSAGE,
    filterAvailableTranslationServices,
    getTranslationServiceUnavailableMessage,
    isTranslationServiceAvailable,
    supportsTranslationBatch,
    supportsNativeTranslationBatch,
} from '@/src/services/translation/capabilities';

describe('browser capability contract', () => {
    it('normalizes Chrome MV3 and keeps Translation API separate from generic Offscreen support', () => {
        const chrome = resolveBrowserCapabilities({browser: ' Chrome ', manifestVersion: 3});
        expect(chrome).toEqual({
            browser: 'chrome',
            manifestVersion: 3,
            offscreenDocument: true,
            extensionDom: true,
            browserTranslation: true,
            imageOcr: true,
            imageTranslation: true,
            areaTranslation: true,
            selectionTtsExtensionPlayback: true,
            selectionTtsPageFallback: true,
        });
        expect(Object.isFrozen(chrome)).toBe(true);

        expect(resolveBrowserCapabilities({browser: 'EDGE', manifestVersion: 3})).toMatchObject({
            browser: 'edge',
            offscreenDocument: true,
            browserTranslation: true,
            imageOcr: true,
            imageTranslation: true,
            areaTranslation: true,
            selectionTtsExtensionPlayback: true,
        });
    });

    it('keeps unsupported Firefox MV3, Opera, Chromium MV2 and unknown targets disabled', () => {
        for (const target of [
            {browser: 'firefox', manifestVersion: 3 as const},
            {browser: 'safari', manifestVersion: 3 as const},
            {browser: 'opera', manifestVersion: 3 as const},
            {browser: 'chrome', manifestVersion: 2 as const},
            {browser: '   ', manifestVersion: 3 as const},
        ]) {
            expect(resolveBrowserCapabilities(target)).toMatchObject({
                offscreenDocument: false,
                browserTranslation: false,
                imageOcr: false,
                imageTranslation: false,
                areaTranslation: false,
                selectionTtsExtensionPlayback: false,
                selectionTtsPageFallback: true,
            });
        }
    });

    it.each(['firefox', 'safari'])('%s MV2 uses shared DOM features without claiming native Offscreen or Chrome Translator', browser => {
        expect(resolveBrowserCapabilities({browser, manifestVersion: 2})).toMatchObject({
            offscreenDocument: false,
            extensionDom: true,
            browserTranslation: false,
            imageOcr: true,
            imageTranslation: true,
            areaTranslation: true,
            selectionTtsExtensionPlayback: true,
            selectionTtsPageFallback: true,
        });
    });

    it('detects Edge and respects the API exposure in extension pages', () => {
        const chrome = resolveBrowserCapabilities({browser: 'chrome', manifestVersion: 3});
        const edge = applyRuntimeBrowserConstraints(
            chrome,
            'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
            false,
        );
        expect(edge).toMatchObject({
            browser: 'edge',
            manifestVersion: 3,
            offscreenDocument: true,
            browserTranslation: false,
            imageTranslation: true,
        });
        expect(Object.isFrozen(edge)).toBe(true);
        expect(applyRuntimeBrowserConstraints(chrome, 'Edg/148.0', true))
            .toMatchObject({browser: 'edge', browserTranslation: true});
        expect(applyRuntimeBrowserConstraints(chrome, 'Chrome/157.0', false).browserTranslation).toBe(false);
        expect(applyRuntimeBrowserConstraints(chrome, 'Android Chrome/157.0', true).browserTranslation).toBe(false);
        expect(applyRuntimeBrowserConstraints(chrome, 'Mozilla/5.0 Chrome/131.0.0.0')).toBe(chrome);
        const firefox = resolveBrowserCapabilities({browser: 'firefox', manifestVersion: 2});
        expect(applyRuntimeBrowserConstraints(firefox, 'EdgA/131.0')).toBe(firefox);
        expect(applyRuntimeBrowserConstraints(chrome, 'EdgiOS/131.0').browser).toBe('edge');
        expect(readRuntimeUserAgent({navigator: {userAgent: 'Edg/131'}})).toBe('Edg/131');
        expect(readRuntimeUserAgent({})).toBe('');
        expect(readRuntimeUserAgent({navigator: {userAgent: 1}})).toBe('');
    });

    it.each([
        {context: 'options without Translator', protocol: 'chrome-extension:', hasDocument: true, hasApi: false, available: false},
        {context: 'offscreen with Translator', protocol: 'chrome-extension:', hasDocument: true, hasApi: true, available: true},
        {context: 'extension worker', protocol: 'chrome-extension:', hasDocument: false, hasApi: false, available: true},
        {context: 'web page', protocol: 'https:', hasDocument: true, hasApi: false, available: true},
    ])('evaluates browser translation on load in $context', async ({protocol, hasDocument, hasApi, available}) => {
        vi.resetModules();
        vi.stubEnv('BROWSER', 'chrome');
        vi.stubGlobal('location', {protocol});
        vi.stubGlobal('document', hasDocument ? {} : undefined);
        vi.stubGlobal('Translator', hasApi ? {create: vi.fn()} : undefined);
        vi.stubGlobal('translation', undefined);
        try {
            const {browserCapabilities: runtime} = await import('@/src/platform/browser/capabilities');
            expect(runtime.browserTranslation).toBe(available);
        } finally {
            vi.unstubAllGlobals();
            vi.unstubAllEnvs();
            vi.resetModules();
        }
    });

    it('restricts Firefox-shared DOM features when its package runs in Thunderbird', () => {
        const firefox = resolveBrowserCapabilities({browser: 'firefox', manifestVersion: 2});
        const thunderbird = applyRuntimeBrowserConstraints(
            firefox,
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Thunderbird/140.0',
        );
        expect(thunderbird).toMatchObject({
            browser: 'thunderbird',
            manifestVersion: 2,
            extensionDom: false,
            imageOcr: false,
            imageTranslation: false,
            areaTranslation: false,
            selectionTtsExtensionPlayback: false,
        });
        expect(applyRuntimeBrowserConstraints(firefox, 'Firefox/140.0')).toBe(firefox);
    });

    it('derives safe defaults when WXT compile-time env fields are missing or invalid', () => {
        expect(browserBuildTargetFromEnv()).toEqual({browser: 'unknown', manifestVersion: 2});
        expect(browserBuildTargetFromEnv({BROWSER: ''})).toEqual({browser: 'unknown', manifestVersion: 2});
        expect(browserBuildTargetFromEnv({BROWSER: ' Chrome '})).toEqual({browser: 'chrome', manifestVersion: 3});
        expect(browserBuildTargetFromEnv({BROWSER: 'edge'})).toEqual({browser: 'edge', manifestVersion: 3});
        expect(browserBuildTargetFromEnv({BROWSER: 'firefox'})).toEqual({browser: 'firefox', manifestVersion: 2});
        expect(browserBuildTargetFromEnv({BROWSER: 'chrome', MANIFEST_VERSION: 2})).toEqual({
            browser: 'chrome', manifestVersion: 2,
        });
        expect(browserBuildTargetFromEnv({BROWSER: 'firefox', MANIFEST_VERSION: 3})).toEqual({
            browser: 'firefox', manifestVersion: 3,
        });
        expect(browserBuildTargetFromEnv({
            BROWSER: 1,
            MANIFEST_VERSION: 4,
        } as unknown as Partial<ImportMetaEnv>)).toEqual({browser: 'unknown', manifestVersion: 2});
        expect(browserBuildTargetFromEnv()).toEqual({browser: 'unknown', manifestVersion: 2});
        expect(browserCapabilities).toMatchObject({
            browser: 'unknown',
            manifestVersion: 2,
            offscreenDocument: false,
            browserTranslation: false,
        });
        expect(browserCapabilityBuildMarker).toBe('__FLUENTREAD_BROWSER_CAPABILITY_BUILD__:undefined:mvundefined__');
        expect(browserCapabilities.buildTargetMarker).toBe(browserCapabilityBuildMarker);
        expect(Object.isFrozen(browserCapabilities)).toBe(true);
    });
});

describe('translation service capability contract', () => {
    const chrome = resolveBrowserCapabilities({browser: 'chrome', manifestVersion: 3});
    const firefox = resolveBrowserCapabilities({browser: 'firefox', manifestVersion: 2});
    afterEach(() => {planBuild.enabled = false;});

    it('keeps ChatGPT out of public choices and enables only the explicit extension experiment without mutating options', () => {
        const options = [{value: services.microsoft, label: 'Microsoft'}, {value: services.chatgptPlan, label: 'ChatGPT'}];
        for (const capability of [chrome, firefox]) {
            expect(isTranslationServiceAvailable(services.chatgptPlan, capability)).toBe(false);
            expect(getTranslationServiceUnavailableMessage(services.chatgptPlan, capability)).toContain('尚未开放公开接入');
            expect(filterAvailableTranslationServices(options, capability)).toEqual([options[0]]);
        }
        planBuild.enabled = true;
        for (const capability of [chrome, firefox]) {
            expect(filterAvailableTranslationServices(options, capability)).toEqual(options);
            expect(getTranslationServiceUnavailableMessage(services.chatgptPlan, capability)).toBeNull();
        }
        const userscript = resolveBrowserCapabilities({browser: 'userscript', manifestVersion: 2});
        expect(isTranslationServiceAvailable(services.chatgptPlan, userscript)).toBe(false);
        expect(getTranslationServiceUnavailableMessage(services.chatgptPlan, userscript)).toContain('脚本版');
        expect(options).toHaveLength(2);
    });

    it('keeps local models available only with an extension DOM runtime', () => {
        expect(isTranslationServiceAvailable(services.localTranslation, chrome)).toBe(true);
        expect(isTranslationServiceAvailable(services.localTranslation, firefox)).toBe(true);
        const unavailable = {...chrome, extensionDom: false};
        expect(isTranslationServiceAvailable(services.localTranslation, unavailable)).toBe(false);
        expect(getTranslationServiceUnavailableMessage(services.localTranslation, unavailable))
            .toContain('不支持扩展本地模型翻译');
    });

    it('keeps normal providers available and gates only Chrome built-in translation', () => {
        expect(isTranslationServiceAvailable(services.microsoft, firefox)).toBe(true);
        expect(isTranslationServiceAvailable(services.chromeTranslator, chrome)).toBe(true);
        expect(isTranslationServiceAvailable(services.chromeTranslator, firefox)).toBe(false);
        expect(isTranslationServiceAvailable(services.chromeTranslator, resolveBrowserCapabilities({browser: 'edge', manifestVersion: 3}))).toBe(true);
        expect(isTranslationServiceAvailable(services.chromeTranslator)).toBe(false);
    });

    it('returns a stable user-facing reason only for unavailable services', () => {
        expect(getTranslationServiceUnavailableMessage(services.microsoft, firefox)).toBeNull();
        expect(getTranslationServiceUnavailableMessage(services.chromeTranslator, chrome)).toBeNull();
        expect(getTranslationServiceUnavailableMessage(services.chromeTranslator, firefox))
            .toContain('本地模型翻译');
        expect(getTranslationServiceUnavailableMessage(services.chromeTranslator, applyRuntimeBrowserConstraints(chrome, 'Edg/131', false)))
            .toContain('Edge 148');
        expect(getTranslationServiceUnavailableMessage(services.chromeTranslator, applyRuntimeBrowserConstraints(chrome, 'Chrome/120', false)))
            .toContain('Chrome 138');
        expect(getTranslationServiceUnavailableMessage(services.chromeTranslator))
            .toBe(BROWSER_TRANSLATOR_UNAVAILABLE_MESSAGE);
    });

    it('filters unsupported Chrome translation without mutating the caller options', () => {
        const options = [
            {value: services.microsoft, label: 'Microsoft'},
            {value: services.chromeTranslator, label: 'Chrome'},
        ] as const;
        expect(filterAvailableTranslationServices(options, firefox)).toEqual([options[0]]);
        expect(filterAvailableTranslationServices(options, chrome)).toEqual(options);
        expect(filterAvailableTranslationServices(options)).toEqual([options[0]]);
        expect(options).toHaveLength(2);
    });

    it('只把明确实现数组协议的 provider 标记为可批量翻译', () => {
        expect(supportsTranslationBatch(services.microsoft)).toBe(true);
        expect(supportsTranslationBatch(services.freeTranslation)).toBe(true);
        expect(supportsTranslationBatch(services.openai)).toBe(true);
        expect(supportsTranslationBatch(services.google)).toBe(true);
        expect(supportsTranslationBatch(services.deepL)).toBe(true);
        expect(supportsTranslationBatch(services.azureTranslator)).toBe(true);
        expect(supportsTranslationBatch(services.googleCloudTranslation)).toBe(true);
        expect(supportsTranslationBatch(services.deeplx)).toBe(false);
        expect(supportsTranslationBatch(services.chromeTranslator)).toBe(true);
        expect(supportsTranslationBatch(services.localTranslation)).toBe(true);
        expect(supportsTranslationBatch(services.tongyi)).toBe(false);
    });

    it('自动合批只用于真正的原生多文本接口，与逐条数组和 AI 协议区分', () => {
        for (const service of [services.google, services.microsoft, services.deepL,
            services.azureTranslator, services.googleCloudTranslation]) {
            expect(supportsNativeTranslationBatch(service)).toBe(true);
        }
        for (const service of [services.freeTranslation, services.bilibili, services.openai,
            services.deeplx, services.chromeTranslator, services.localTranslation, services.tongyi, 'unknown']) {
            expect(supportsNativeTranslationBatch(service)).toBe(false);
        }
    });
});
