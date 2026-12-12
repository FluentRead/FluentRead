/**
 * @file src/app/content/commandPaletteFeature.ts
 * 文件职责：为内容脚本组合根构建全局命令面板的注册表定义与动作桥接端口，将面板命令映射到既有全文翻译、局部翻译、圈选、页面导航、写作助手呼出和开关动作。
 * 主要内容：实现 createCommandPaletteContentFeature，集中装配快捷键展示（含写作助手呼出快捷键）、配置补丁提交、写作助手程序化打开、后台页面打开请求和当前页智能高亮切换，让命令面板 feature 不直接依赖其他业务 feature 的内部实现。
 * 模块边界：本文件属于 app/content 组合层，只通过各 feature 的 public 契约与 config store 组装动作，不实现 UI 渲染或搜索算法。
 */
import browser from 'webextension-polyfill';
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import type {Config} from '@/src/core/config/model';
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
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {writingHotkeyDisplayName} from '@/src/core/config/writing';
import {showPageNotice} from '@/src/features/page-notice/public';
import type {BrowserCapabilities} from '@/src/platform/browser/capabilities';
import {requestConfigPatch} from '@/src/services/config/store';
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

function formatConfiguredShortcut(hotkey: string | undefined, customHotkey: string | undefined): string | undefined {
    const resolved = resolveConfiguredHotkey(hotkey, customHotkey);
    if (!resolved || resolved === 'none') return undefined;
    const parsed = parseHotkey(resolved);
    return parsed.isValid ? parsed.displayName : resolved;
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
            switchVideoSubtitleMode: () => {
                const controller = getActiveVideoSubtitleModeController();
                controller?.switchMode();
            },
            startSectionTranslation: () => startSectionTranslationPicker(),
            startAreaTranslation: () => startAreaTranslationFromContextMenu(),
            openSidepanel: () => sendNavigationMessage({type: 'openTranslationSidepanel'}),
            openDocumentTranslation: () => sendNavigationMessage({type: 'openDocumentWorkspace'}),
            openReaderMode: async () => {
                // 阅读器模式：提取当前页正文交给后台，在文档工作台中翻译阅读；没有可读正文时不打开工作台。
                const draft = await captureReaderArticle(window.document);
                return draft ? sendNavigationMessage({type: 'openReaderArticle', title: draft.title, html: draft.html, url: window.location.href}) : false;
            },
            openLearningCenter: () => sendNavigationMessage({type: 'openOptionsPage', section: 'settings-vocabulary'}),
            openSettings: () => sendNavigationMessage({type: 'openOptionsPage'}),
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
            canOpenDocument: () => capabilities.browser !== 'userscript' && !isThunderbird,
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
