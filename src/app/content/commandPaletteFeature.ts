/**
 * @file src/app/content/commandPaletteFeature.ts
 * 文件职责：为内容脚本组合根构建全局命令面板的注册表定义与动作桥接端口，将面板命令映射到既有全文翻译、局部翻译、圈选、服务/目标语言切换、站点规则、缓存清理、页面导航、写作助手呼出和开关动作。
 * 主要内容：实现 createCommandPaletteContentFeature，集中装配快捷键展示（含写作助手呼出快捷键）、可用服务与目标语言子选项、当前站点始终翻译/禁用规则切换、缓存清理、配置补丁提交、写作助手程序化打开、后台页面打开请求和当前页智能高亮切换，让命令面板 feature 不直接依赖其他业务 feature 的内部实现。
 * 模块边界：本文件属于 app/content 组合层，只通过各 feature 的 public 契约与 config store 组装动作，不实现 UI 渲染或搜索算法。
 */
import browser from 'webextension-polyfill';
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import type {Config} from '@/src/core/config/model';
import {services} from '@/src/core/config/catalog';
import {serviceOptions} from '@/src/core/config/catalog/options';
import {withCompositeTranslationServiceOptions} from '@/src/core/config/compositeTranslation';
import {withCustomOpenAIServiceOptions} from '@/src/core/config/customOpenAI';
import {featureServiceDefinitions, getFeatureService} from '@/src/core/config/featureServices';
import {filterEnabledTranslationServices} from '@/src/core/config/serviceAvailability';
import {parseHotkey, resolveConfiguredHotkey} from '@/src/core/hotkey';
import {areaTranslationHotkeyDisplayName} from '@/src/core/config/areaTranslation';
import {sectionTranslationHotkeyDisplayName} from '@/src/core/config/sectionTranslation';
import {
    buildGoogleWebTranslateUrl,
    wholePageTranslateHotkeyDisplayName,
} from '@/src/core/config/wholePageTranslate';
import {
    resolveReservedVideoSubtitleModeHotkey,
    videoSubtitleModeHotkeyDisplayName,
} from '@/src/core/config/videoSubtitleShortcut';
import {normalizeUiLanguage, translate, translateLegacyText, type UiLanguage} from '@/src/core/i18n';
import {translateServiceLabel} from '@/src/core/i18n/serviceLabels';
import {translationLanguageOptions} from '@/src/core/language/catalog';
import {
    findBestSiteRuleMatch,
    isExtensionDisabledOnSite,
    normalizeAlwaysTranslateDomains,
    normalizeDisabledExtensionDomains,
    normalizeNeverAutoTranslateDomains,
    normalizeSiteHostname,
    resolveSiteAutoTranslateState,
} from '@/src/core/site-rules/domain';
import {writingHotkeyDisplayName} from '@/src/core/config/writing';
import type {CommandPaletteChoiceItem} from '@/src/features/command-palette/public';
import {showPageNotice} from '@/src/features/page-notice/public';
import type {BrowserCapabilities} from '@/src/platform/browser/capabilities';
import {requestConfigPatch} from '@/src/services/config/store';
import {filterAvailableTranslationServices} from '@/src/services/translation/capabilities';
import {openLazyWritingAssistantForActiveEditor} from './learningFeatures';
import type {ContentFeatureDefinition} from './featureRegistry';
// 直接引用提取模块而不走功能桶文件：内容脚本包不能带入 PDF 阅读器等文档翻译的重依赖。
import {captureReaderArticle} from '@/src/features/document-translation/content/readerArticleCapture';
import type {InformationHighlightContentRuntime} from './informationHighlight';
import {
    autoTranslateEnglishPage,
    getActiveVideoSubtitleModeController,
    getWholePageTranslateBarState,
    isCommandPaletteMounted,
    isFullPageTranslationActive,
    mountCommandPalette,
    openWholePageGoogleWebTranslate,
    restoreOriginalContent,
    startAreaTranslationFromContextMenu,
    startSectionTranslationPicker,
    triggerWholePageReplaceTranslation,
    unmountCommandPalette,
    videoSubtitleModeLabelKey,
} from './features';

const ZERO_SETUP_SERVICES: ReadonlySet<string> = new Set([
    services.freeTranslation,
    services.microsoft,
    services.google,
    services.bilibili,
    services.myMemory,
    services.deeplx,
    services.chromeTranslator,
    services.localTranslation,
    services.ollama,
]);

const BASE_SERVICE_OPTIONS = serviceOptions.filter((option) => !('disabled' in option && option.disabled === true));

function formatConfiguredShortcut(hotkey: string | undefined, customHotkey: string | undefined): string | undefined {
    const resolved = resolveConfiguredHotkey(hotkey, customHotkey);
    if (!resolved || resolved === 'none') return undefined;
    const parsed = parseHotkey(resolved);
    return parsed.isValid ? parsed.displayName : resolved;
}

function localizeServiceLabel(rawLabel: string, uiLanguage: UiLanguage): string {
    return translateServiceLabel(rawLabel, uiLanguage) ?? translateLegacyText(rawLabel, uiLanguage);
}

function listAllServiceOptions(config: Config) {
    return withCompositeTranslationServiceOptions(
        withCustomOpenAIServiceOptions(BASE_SERVICE_OPTIONS, config.customOpenAIProviders),
        config.compositeTranslationProviders,
    );
}

function resolveServiceDisplayLabel(config: Config, serviceId: string, uiLanguage: UiLanguage): string {
    const matched = listAllServiceOptions(config).find((option) => option.value === serviceId);
    return matched ? localizeServiceLabel(matched.label, uiLanguage) : serviceId;
}

function buildServiceChoices(
    config: Config,
    capabilities: BrowserCapabilities,
    uiLanguage: UiLanguage,
): CommandPaletteChoiceItem[] {
    const enabled = filterAvailableTranslationServices(
        filterEnabledTranslationServices(listAllServiceOptions(config), config.disabledTranslationServices),
        capabilities,
    );
    const assigned = new Set<string>();
    for (const feature of featureServiceDefinitions) {
        const assignedService = getFeatureService(config, feature);
        if (assignedService) assigned.add(assignedService);
    }
    for (const provider of config.customOpenAIProviders) assigned.add(provider.id);
    for (const provider of config.compositeTranslationProviders) assigned.add(provider.id);

    const currentBadge = translate('commandPalette.submenu.currentBadge', uiLanguage);
    const currentBucket: CommandPaletteChoiceItem[] = [];
    const assignedBucket: CommandPaletteChoiceItem[] = [];
    const zeroSetupBucket: CommandPaletteChoiceItem[] = [];
    const otherBucket: CommandPaletteChoiceItem[] = [];

    for (const option of enabled) {
        const isCurrent = option.value === config.service;
        const localized = localizeServiceLabel(option.label, uiLanguage);
        const searchTerms = 'searchTerms' in option && Array.isArray(option.searchTerms) ? option.searchTerms : [];
        const choice: CommandPaletteChoiceItem = {
            id: option.value,
            title: localized,
            keywords: [option.value, option.label, ...searchTerms],
            badge: isCurrent ? currentBadge : undefined,
            active: isCurrent,
        };
        if (isCurrent) currentBucket.push(choice);
        else if (assigned.has(option.value)) assignedBucket.push(choice);
        else if (ZERO_SETUP_SERVICES.has(option.value)) zeroSetupBucket.push(choice);
        else otherBucket.push(choice);
    }
    return [...currentBucket, ...assignedBucket, ...zeroSetupBucket, ...otherBucket];
}

function formatTargetLanguageLabel(languageCode: string): string {
    const matched = translationLanguageOptions.find((option) => option.value === languageCode);
    if (!matched) return languageCode;
    return matched.label.split(' / ')[0]!;
}

function currentPageHost(): string | null {
    if (typeof window === 'undefined') return null;
    const host = normalizeSiteHostname(window.location.href);
    return host || null;
}

type ConfigPatchSender = NonNullable<Parameters<typeof requestConfigPatch>[1]>;

const sendConfigMessage: ConfigPatchSender = (message) => (
    browser.runtime.sendMessage(message) as ReturnType<ConfigPatchSender>
);

async function sendNavigationMessage(message: Record<string, unknown>): Promise<boolean> {
    const response = await browser.runtime.sendMessage(message) as {success?: boolean} | undefined;
    return response?.success !== false;
}

export function createCommandPaletteContentFeature(
    ctx: ContentScriptContext,
    config: Config,
    capabilities: BrowserCapabilities,
    informationHighlight?: Pick<InformationHighlightContentRuntime, 'getState' | 'setEnabled'>,
): ContentFeatureDefinition {
    const isThunderbird = capabilities.browser === 'thunderbird';
    return {
        id: 'command-palette',
        isEnabled: () => capabilities.browser !== 'userscript' && config.on !== false && config.commandPaletteEnabled !== false,
        mount: () => mountCommandPalette(ctx, {
            isFullPageActive: () => isFullPageTranslationActive(),
            toggleFullPage: () => {
                if (isFullPageTranslationActive()) restoreOriginalContent();
                else autoTranslateEnglishPage();
            },
            isWholePageReplaceActive: () => {
                const bar = getWholePageTranslateBarState();
                return bar.modeActive && bar.fullPageActive;
            },
            toggleWholePageReplace: () => {
                triggerWholePageReplaceTranslation();
            },
            canWholePageReplace: () => config.on !== false,
            openGoogleWebTranslate: () => openWholePageGoogleWebTranslate({
                getConfig: () => ({
                    on: config.on !== false,
                    to: config.to,
                    wholePageTranslateBarVisibility: config.wholePageTranslateBarVisibility,
                }),
            }),
            canOpenGoogleWebTranslate: () => config.on !== false
                && typeof window !== 'undefined'
                && buildGoogleWebTranslateUrl(window.location.href, config.to) !== null,
            switchDisplayMode: async () => {
                await requestConfigPatch({display: config.display === 1 ? 0 : 1}, sendConfigMessage);
            },
            getCurrentServiceLabel: () => resolveServiceDisplayLabel(config, config.service, normalizeUiLanguage(config.uiLanguage)),
            getServiceChoices: () => buildServiceChoices(config, capabilities, normalizeUiLanguage(config.uiLanguage)),
            selectService: async (serviceId: string) => {
                const uiLanguage = normalizeUiLanguage(config.uiLanguage);
                if (serviceId !== config.service) {
                    await requestConfigPatch({service: serviceId}, sendConfigMessage);
                }
                showPageNotice(
                    translate('commandPalette.notice.serviceSwitched', uiLanguage, {
                        service: resolveServiceDisplayLabel(config, serviceId, uiLanguage),
                    }),
                    'success',
                    {key: 'command-palette-service'},
                );
                return true;
            },
            getCurrentTargetLanguageLabel: () => formatTargetLanguageLabel(config.to),
            selectTargetLanguage: async (language: string) => {
                const uiLanguage = normalizeUiLanguage(config.uiLanguage);
                if (language !== config.to) {
                    await requestConfigPatch({to: language}, sendConfigMessage);
                }
                showPageNotice(
                    translate('commandPalette.notice.targetLanguageSwitched', uiLanguage, {
                        language: formatTargetLanguageLabel(language),
                    }),
                    'success',
                    {key: 'command-palette-language'},
                );
                return true;
            },
            switchVideoSubtitleMode: () => {
                const controller = getActiveVideoSubtitleModeController();
                controller?.switchMode();
            },
            startSectionTranslation: () => startSectionTranslationPicker(),
            startAreaTranslation: () => startAreaTranslationFromContextMenu(),
            openSidepanel: () => sendNavigationMessage({type: 'openTranslationSidepanel'}),
            openTranslationCenter: () => sendNavigationMessage({type: 'openOptionsPage', section: 'settings-translation-center'}),
            openGlossary: () => sendNavigationMessage({type: 'openOptionsPage', section: 'settings-glossary'}),
            openDocumentTranslation: () => sendNavigationMessage({type: 'openDocumentWorkspace'}),
            openReaderMode: async () => {
                // 阅读器模式：提取当前页正文交给后台，在文档工作台中翻译阅读；没有可读正文时不打开工作台。
                const draft = await captureReaderArticle(window.document);
                return draft ? sendNavigationMessage({type: 'openReaderArticle', title: draft.title, html: draft.html, url: window.location.href}) : false;
            },
            openLearningCenter: () => sendNavigationMessage({type: 'openOptionsPage', section: 'settings-vocabulary'}),
            openSettings: () => sendNavigationMessage({type: 'openOptionsPage'}),
            clearTranslationCache: async () => {
                const response = await browser.runtime.sendMessage({type: 'clearTranslationCache'}) as {success?: boolean} | undefined;
                if (response?.success !== true) return false;
                showPageNotice(
                    translate('commandPalette.notice.cacheCleared', normalizeUiLanguage(config.uiLanguage)),
                    'success',
                    {key: 'command-palette-cache'},
                );
                return true;
            },
            canToggleSiteRules: () => Boolean(currentPageHost()),
            isSiteAlwaysTranslateEnabled: () => {
                const host = currentPageHost();
                if (!host) return false;
                return resolveSiteAutoTranslateState(window.location.href, {
                    on: true,
                    autoTranslate: config.autoTranslate === true,
                    alwaysTranslateDomains: config.alwaysTranslateDomains,
                    neverAutoTranslateDomains: config.neverAutoTranslateDomains,
                    disabledExtensionDomains: [],
                }).shouldAutoTranslate;
            },
            toggleSiteAlwaysTranslate: async () => {
                const host = currentPageHost();
                if (!host) return false;
                const uiLanguage = normalizeUiLanguage(config.uiLanguage);
                const currentAlways = normalizeAlwaysTranslateDomains(config.alwaysTranslateDomains);
                const currentNever = normalizeNeverAutoTranslateDomains(config.neverAutoTranslateDomains);
                const currentState = resolveSiteAutoTranslateState(window.location.href, {
                    on: true,
                    autoTranslate: config.autoTranslate === true,
                    alwaysTranslateDomains: currentAlways,
                    neverAutoTranslateDomains: currentNever,
                    disabledExtensionDomains: [],
                });
                const patch: Partial<Pick<Config, 'alwaysTranslateDomains' | 'neverAutoTranslateDomains'>> = {};
                if (currentState.shouldAutoTranslate) {
                    const nextAlways = currentAlways.filter((item) => item !== host);
                    const stillAuto = resolveSiteAutoTranslateState(window.location.href, {
                        on: true,
                        autoTranslate: config.autoTranslate === true,
                        alwaysTranslateDomains: nextAlways,
                        neverAutoTranslateDomains: currentNever,
                        disabledExtensionDomains: [],
                    }).shouldAutoTranslate;
                    if (nextAlways.length !== currentAlways.length) patch.alwaysTranslateDomains = nextAlways;
                    if (stillAuto) {
                        patch.neverAutoTranslateDomains = currentNever.includes(host) ? currentNever : [...currentNever, host];
                    }
                    await requestConfigPatch(patch, sendConfigMessage);
                    showPageNotice(
                        translate('commandPalette.notice.siteAlwaysTranslateOff', uiLanguage, {domain: host}),
                        'success',
                        {key: 'command-palette-site-rule'},
                    );
                    return true;
                }
                const nextNever = currentNever.filter((item) => item !== host);
                const autoAfterUnexclude = resolveSiteAutoTranslateState(window.location.href, {
                    on: true,
                    autoTranslate: config.autoTranslate === true,
                    alwaysTranslateDomains: currentAlways,
                    neverAutoTranslateDomains: nextNever,
                    disabledExtensionDomains: [],
                }).shouldAutoTranslate;
                if (nextNever.length !== currentNever.length) patch.neverAutoTranslateDomains = nextNever;
                if (!autoAfterUnexclude) {
                    patch.alwaysTranslateDomains = currentAlways.includes(host) ? currentAlways : [...currentAlways, host];
                }
                await requestConfigPatch(patch, sendConfigMessage);
                showPageNotice(
                    translate('commandPalette.notice.siteAlwaysTranslateOn', uiLanguage, {domain: host}),
                    'success',
                    {key: 'command-palette-site-rule'},
                );
                return true;
            },
            isSiteDisabled: () => {
                const host = currentPageHost();
                return Boolean(host && isExtensionDisabledOnSite(window.location.href, config.disabledExtensionDomains));
            },
            toggleSiteDisable: async () => {
                const host = currentPageHost();
                if (!host) return false;
                const uiLanguage = normalizeUiLanguage(config.uiLanguage);
                const currentDisabled = normalizeDisabledExtensionDomains(config.disabledExtensionDomains);
                const matched = findBestSiteRuleMatch(window.location.href, currentDisabled);
                const disabled = matched !== null;
                const targetPattern = disabled ? matched.pattern : host;
                const next = disabled
                    ? currentDisabled.filter((item) => item !== targetPattern)
                    : [...currentDisabled, targetPattern];
                await requestConfigPatch({disabledExtensionDomains: next}, sendConfigMessage);
                showPageNotice(
                    translate(
                        disabled ? 'commandPalette.notice.siteDisabledOff' : 'commandPalette.notice.siteDisabledOn',
                        uiLanguage,
                        {domain: targetPattern},
                    ),
                    'success',
                    {key: 'command-palette-site-rule'},
                );
                return true;
            },
            openWritingAssistant: () => openLazyWritingAssistantForActiveEditor(ctx),
            canOpenWritingAssistant: () => capabilities.browser !== 'userscript' && config.on !== false && config.writing?.enabled === true,
            toggleFloatingBall: async () => {
                await requestConfigPatch({disableFloatingBall: config.disableFloatingBall !== true}, sendConfigMessage);
            },
            toggleSmartHighlight: () => {
                if (!informationHighlight) return false;
                const enable = !informationHighlight.getState().enabled;
                const state = informationHighlight.setEnabled(enable);
                if (state.phase === 'unsupported') {
                    showPageNotice(
                        translate('informationHighlight.notice.unsupported', normalizeUiLanguage(config.uiLanguage)),
                        'error',
                        {key: 'information-highlight'},
                    );
                    return false;
                }
                showPageNotice(
                    translate(state.enabled ? 'informationHighlight.notice.on' : 'informationHighlight.notice.off', normalizeUiLanguage(config.uiLanguage)),
                    'success',
                    {key: 'information-highlight'},
                );
                return true;
            },
            isSmartHighlightActive: () => informationHighlight?.getState().enabled === true,
            toggleWritingAssistant: async () => {
                const nextWriting = {...config.writing, enabled: config.writing?.enabled !== true};
                await requestConfigPatch({writing: nextWriting}, sendConfigMessage);
            },
            canSectionTranslate: () => !isThunderbird,
            canAreaTranslate: () => capabilities.areaTranslation && config.selectionAreaEnabled === true,
            canOpenSidepanel: () => capabilities.browser !== 'userscript' && !isThunderbird,
            canOpenTranslationCenter: () => capabilities.browser !== 'userscript',
            canOpenGlossary: () => capabilities.browser !== 'userscript',
            canOpenDocument: () => capabilities.browser !== 'userscript' && !isThunderbird,
            canClearTranslationCache: () => capabilities.browser !== 'userscript',
            canOpenReaderMode: () => capabilities.browser !== 'userscript' && !isThunderbird
                && typeof window !== 'undefined'
                && /^https?:$/iu.test(window.location.protocol) && window.top === window,
            canSmartHighlight: () => Boolean(informationHighlight),
            canSwitchVideoSubtitleMode: () => Boolean(getActiveVideoSubtitleModeController()),
            getVideoSubtitleModeLabel: () => {
                const controller = getActiveVideoSubtitleModeController();
                return controller
                    ? translate(videoSubtitleModeLabelKey(controller.getCurrentMode()), normalizeUiLanguage(config.uiLanguage))
                    : undefined;
            },
            shortcuts: () => ({
                fullPage: formatConfiguredShortcut(config.floatingBallHotkey, config.customFloatingBallHotkey),
                wholePageReplace: config.wholePageTranslateEnabled
                    ? wholePageTranslateHotkeyDisplayName(config.wholePageTranslateHotkey, config.customWholePageTranslateHotkey)
                    : undefined,
                section: !isThunderbird && config.sectionTranslationHotkeyEnabled
                    ? sectionTranslationHotkeyDisplayName(config.sectionTranslationHotkey, config.customSectionTranslationHotkey)
                    : undefined,
                area: config.selectionAreaEnabled
                    ? areaTranslationHotkeyDisplayName(config.selectionAreaHotkey, config.customSelectionAreaHotkey)
                    : undefined,
                smartHighlight: config.informationHighlight?.hotkeyEnabled
                    ? formatConfiguredShortcut('custom', config.informationHighlight.hotkey)
                    : undefined,
                videoSubtitleMode: resolveReservedVideoSubtitleModeHotkey(config)
                    ? videoSubtitleModeHotkeyDisplayName(config.videoSubtitleModeHotkey, config.customVideoSubtitleModeHotkey)
                    : undefined,
                writingHotkey: config.writing?.enabled
                    ? (writingHotkeyDisplayName(config.writing.writingHotkey) || undefined)
                    : undefined,
            }),
        }),
        unmount: unmountCommandPalette,
        isMounted: isCommandPaletteMounted,
    };
}
