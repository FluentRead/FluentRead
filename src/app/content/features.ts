/**
 * @file src/app/content/features.ts
 * 文件职责：定义 content composition root 可使用的同步 feature 公共面，集中汇总页面翻译、局部翻译、悬浮球、划词、区域、图片与输入框能力。
 * 主要内容：汇总当前网页显示模式即时同步端口；从独立 UI 出口装配进度面板，重导出各 feature 的 mount/unmount、状态查询、全文翻译控制、选择文本规范化与输入框配置键，让 runtime 只依赖经过审核的 public 契约；视频字幕运行时改为由 content/runtime 按轻量 URL/媒体判定动态按需加载，不在此 barrel 静态引入。
 * 模块边界：该 barrel 不创建实例、不执行翻译，也不越过 public.ts 读取 feature 内部实现；能力装配和生命周期在 content/runtime，业务逻辑归各 src/features 子模块。
 */
export {
    cancelPendingHoverTranslation,
    handleTranslation,
    autoTranslateEnglishPage,
    invalidateFullPageTranslationSessionCache,
    isFullPageTranslationActive, getTranslationToolbarStatus, getFullPageTranslationDiagnostic, getFullPageTranslationDocumentToken, readFullPageUnchangedCompletion,
    getFullPageTranslationFrameState,
    noteBilingualHostGesture,
    resetFullPageTranslationRouteState,
    createPageTranslationDisplayModeSync,
    openWholePageGoogleWebTranslate,
    restoreOriginalContent,
    subscribeFullPageTranslationProgress,
} from '@/src/features/full-page-translation/public';
export {
    isTranslationProgressPanelMounted,
    mountTranslationProgressPanel,
    unmountTranslationProgressPanel,
} from '@/src/features/full-page-translation/ui/public';
export {
    installWholePageTranslateHotkey,
    isWholePageTranslateBarMounted,
    mountWholePageTranslateBar,
    getWholePageTranslateBarState,
    resetWholePageBarState,
    triggerWholePageReplaceTranslation,
    unmountWholePageTranslateBar,
} from '@/src/features/full-page-translation/ui/wholePageBarPublic';
export {
    getFloatingBallAnchorElement,
    isFloatingBallAllowedOnPage,
    isFloatingBallHiddenForPage,
    mountFloatingBall,
    restoreFloatingBallForPage,
    setFloatingBallPopupOpen,
    subscribeFloatingBallHiddenForPage,
    unmountFloatingBall,
} from './lazyFloatingBall';
export {getActiveVideoSubtitleModeController} from '@/src/features/video-subtitle/content/activeModeController';
export {videoSubtitleModeLabelKey} from '@/src/features/video-subtitle/content/modeShortcut';
export {
    createInputTranslationContentFeature,
    inputBoxTranslationConfigKey,
} from '@/src/features/input-translation/public';
export { mountHoverTranslationContentFeature } from '@/src/features/hover-translation/public';
export { mountQuickTranslationContentFeature } from '@/src/features/quick-translation/public';
export {translateSelectionFromRange} from '@/src/features/selection-translation/public';
export { mountParagraphCopyContentFeature } from '@/src/features/paragraph-copy/public';
export {
    mountSectionTranslationContentFeature,
    startSectionTranslationPicker,
} from '@/src/features/section-translation/public';
export {
    mountSelectionTranslator,
    syncMountedSelection,
    translateSelectionFromContextMenu,
    unmountSelectionTranslator,
} from '@/src/features/selection-translation/public';
export {
    isAreaTranslatorMounted,
    mountAreaTranslator,
    startAreaTranslationFromContextMenu,
    unmountAreaTranslator,
} from '@/src/features/area-translation/public';
export {
    toggleContextMenuImage,
    setMangaPeekOriginal,
    isImageTranslatorNeeded, isImageTranslatorMounted, isMangaReaderPage, mountMangaEntry, unmountMangaEntry,
    mountImageTranslator,
    unmountImageTranslator,
} from './lazyImageTranslation';
export {
    createMouseSelectionGestureTracker,
    createPendingModifierShortcutTracker,
    isKeyboardSelectionKeydown,
    isPureModifierSelectionShortcut,
    readSelectionText,
    shouldIgnoreSelection,
} from '@/src/features/selection-translation/public';

export {mountShareCard, unmountShareCard, isShareCardMounted} from '@/src/features/share-card/public';
export {mountCommandPalette, unmountCommandPalette, isCommandPaletteMounted, openCommandPalette} from '@/src/features/command-palette/public';
