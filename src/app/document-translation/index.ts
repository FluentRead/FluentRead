/**
 * @file src/app/document-translation/index.ts
 * 服务启用：转发统一关闭状态判断与候选过滤，文档首页外壳只依赖本轻量 public API。
 * 文件职责：提供文档翻译首页与冷启动外壳 DocumentApp 所需的最小轻量依赖集合，以及异步加载 workspaceApi 与双语归档的惰性入口。
 * 主要内容：仅导出配置模型/目录/凭据校验、i18n/外观辅助、零 Element Plus 的 UiSelectLite/GlossaryLibrarySelect/UiIcon、纯叶子文档类型与任务/历史/导入控制器（不含 public.ts、runtime.ts、pdfWorkspaceModel、archive/jszip、saxes、pdfParse、reading-memory 或 bilingual-archive 静态依赖）；通过 loadWorkspaceApi() 与 loadBilingualArchive() 按需加载重型能力。
 * 模块边界：不静态导入 src/features/document-translation/public.ts、./runtime 或 ./workspaceApi，确保冷启动首页 JS 维持最小体积；DocumentApp.vue 的 @/src/* 依赖仍唯一经由本文件。
 */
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
export {useUiI18n} from '@/src/ui/i18n';
export {applyInterfaceFont, applyInterfaceReducedMotion} from '@/src/ui/interfaceAppearance';
export {useConfigEditor} from '@/src/features/settings/model/useConfigEditor';
export {default as GlossaryLibrarySelect} from '@/src/ui/components/GlossaryLibrarySelect.vue';
export {default as UiSelectLite, type UiSelectLiteOption, type UiSelectLiteValue} from '@/src/ui/components/UiSelectLite.vue';
export {default as UiIcon} from '@/src/ui/components/UiIcon.vue';
export {getPdfWorkspaceMessage, type PdfWorkspaceMessageKey} from '@/src/core/i18n/messages/pdfWorkspace';
export {
    DOCUMENT_MAX_BYTES,
    PDF_MAX_BYTES,
    PPTX_MAX_BYTES,
    RICH_DOCUMENT_MAX_BYTES,
    documentSegmentsInColumns,
    getDocumentAcceptAttribute,
    type DocumentFormat,
    type DocumentRenderMode,
    type ParsedDocument,
} from '@/src/features/document-translation/core/document';
export {
    DOCUMENT_QUICK_SAMPLES,
    computeHistoryProgress,
    extractDocumentSourceHost,
    filterDocumentHistory,
    formatDocumentFileSize,
    getDocumentFormatTone,
} from '@/src/features/document-translation/ui/presentation';
export {
    DOCUMENT_HISTORY_MAX_SINGLE_FILE_BYTES,
    createDocumentHistory,
    type DocumentHistory,
    type DocumentHistoryRecord,
    type DocumentHistorySummary,
} from '@/src/features/document-translation/services/history';
export {createDocumentHistoryCommitter} from '@/src/features/document-translation/services/historyCommitter';
export {createDocumentImportWorkflow} from '@/src/features/document-translation/services/importWorkflow';
export {
    countCompletedTranslations,
    createDocumentTaskState,
    useDocumentTasks,
    type DocumentQueueItem,
} from '@/src/features/document-translation/ui/useDocumentTasks';
export {normalizePdfAnnotations, type PdfAnnotation} from '@/src/features/document-translation/core/pdfAnnotations';
export {READER_ARTICLE_PARAMETER, WEB_ARTICLE_PARAMETER} from '@/src/features/document-translation/core/webArticle';
export type {MaterialSelection} from '@/src/features/vocabulary/material/protocol';
export const MATERIAL_RESUME_PARAMETER = '__fluentread_material';
export const BILINGUAL_ARCHIVE_MANIFEST_MIME = 'application/vnd.fluentread.bilingual-archive+json';
export const loadBilingualArchive = () => import('@/src/features/bilingual-archive/public');
export const loadWorkspaceApi = () => import('./importRuntime');
