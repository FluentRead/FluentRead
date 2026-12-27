/**
 * @file src/app/document-translation/workspaceApi.ts
 * 文件职责：聚合文档工作台（DocumentWorkspace 及相关 composables/models）所需的重型公共能力与运行时适配器，按需随异步工作台 chunk 加载，避免污染文档首页冷启动包体。
 * 主要内容：转发 document-translation feature 公共契约、运行时翻译/导出/OCR/插图适配器、PDF 工作台状态模型、术语库与阅读记忆服务、学习材料 IPC 客户端、双语归档读写、重遇提示挂载、分段控件与 Read-Along 常量。
 * 模块边界：仅由 DocumentWorkspace 及其专属 composables/models 或 DocumentApp 的懒加载 loadWorkspaceApi() 引用；文档首页 DocumentLanding 与冷启动外壳 DocumentApp 不得静态导入本文件。
 */
export * from '@/src/features/document-translation/public';
export {hasDistinctTranslation} from '@/src/core/translation/result';
export {asArrayBufferBytes} from '@/src/shared/function/arrayBufferBytes';
export {buildGlossaryRevision, findGlossaryMatches, getGlossaryScopeReason, resolveGlossaryEntries} from '@/src/core/glossary';
export {createDocumentMaterialId} from '@/src/core/personal-corrections/public';
export {diagnoseFailure} from '@/src/services/diagnostics';
export {personalCorrections} from '@/src/services/personal-corrections/public';
export {isReadingMemoryEnabled, promoteTermToGlossary, resolvePersonalCorrectionBatch} from '@/src/services/reading-memory/public';
export {materialCapture, materialGet, materialGeneration, MATERIAL_RESUME_PARAMETER, type MaterialRecord, type MaterialSelection} from '@/src/features/vocabulary/material/public';
export {TranslationRequestError, serializeTranslationError} from '@/src/services/translation/errors';
export {
    createDocumentDownload,
    createPdfFigureImagePorts,
    createPdfPageRecognizer,
    documentRetryBackoff,
    recognizeHybridPdfRegions,
    translateDocumentSegments,
    translatePdfFigureLabels,
} from './runtime';
export {mountDocumentReencounter} from './reencounterRuntime';
export {
    buildPdfExportExtraOptions,
    classifyPdfImportError,
    deriveDownloadSplitMenuState,
    deriveTranslateSplitMenuState,
    isPdfPageOcrEligible,
    PDF_EXPORT_PRESETS,
    resolveDocumentReaderDescriptor,
    resolvePdfTranslationScope,
    type PdfExportQualityPreset,
    type PdfTranslationScopeMode,
} from '@/src/features/document-translation/ui/pdfWorkspaceModel';
export {default as SegmentedControl} from '@/src/features/settings/ui/components/SegmentedControl.vue';
export {READ_ALONG_PORT_NAME} from '@/src/core/messaging/offscreen';
export {
    BILINGUAL_ARCHIVE_MANIFEST_MIME,
    exportDocumentBilingualArchive,
    restoreDocumentFromBilingualArchive,
} from '@/src/features/bilingual-archive/public';
export {Config} from '@/src/core/config/model';
export {getMissingCredentialMessage} from '@/src/core/config/validation';
export {filterEnabledTranslationServices, isTranslationServiceDisabled} from '@/src/core/config/serviceAvailability';
export {
    getMultilingualTargetLanguageLabel,
    options,
    resolveConfiguredModel,
    servicesType,
} from '@/src/core/config/catalog';
export {
    getCustomOpenAIProvider,
    withCustomOpenAIServiceOptions,
} from '@/src/core/config/customOpenAI';
export {getAvailableServiceModels} from '@/src/core/config/featureModels';
export {
    featureServiceDefinitions,
    getFeatureModelOverrideById,
    setFeatureModelOverride,
} from '@/src/core/config/featureServices';
export {
    getCompositeTranslationConfigFingerprint,
    hasCompositeTranslationAIContext,
    isCompositeTranslationProviderId,
    withCompositeTranslationServiceOptions,
} from '@/src/core/config/compositeTranslation';
export {
    config as runtimeConfig,
    configReady,
    requestConfigPatch,
    subscribeConfig,
} from '@/src/services/config/store';
export {
    filterAvailableTranslationServices,
    getTranslationServiceUnavailableMessage,
    supportsTranslationGlossary,
} from '@/src/services/translation/capabilities';
export {getPdfWorkspaceMessage, type PdfWorkspaceMessageKey} from '@/src/core/i18n/messages/pdfWorkspace';
export {useUiI18n} from '@/src/ui/i18n';
export {useConfigEditor} from '@/src/features/settings/model/useConfigEditor';
export {default as GlossaryLibrarySelect} from '@/src/ui/components/GlossaryLibrarySelect.vue';
export {default as UiSelectLite, type UiSelectLiteOption, type UiSelectLiteValue} from '@/src/ui/components/UiSelectLite.vue';
export {default as UiIcon} from '@/src/ui/components/UiIcon.vue';
