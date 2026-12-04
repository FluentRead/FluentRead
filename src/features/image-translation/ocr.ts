/**
 * @file src/features/image-translation/ocr.ts
 * 文件职责：为扩展自身页面与 Node 测试环境提供不依赖 content-script/webextension-polyfill 的领域出口，让文档翻译页面识别扫描版 PDF 并执行背景修复。
 * 主要内容：再导出图片文字识别函数、高保真文档 OCR 识别入口、扫描文档区域背景修复端口与识别行类型；识别语言包、Worker 与缓存沿用图片翻译已有的运行时和下载位置。
 * 模块边界：只能在拥有扩展源的页面或纯 Node 环境里使用（文档页、离屏文档、单测），不引入 browser-polyfill 或内容脚本 UI；本文件不触发翻译，也不暴露 Worker 细节。
 */
export {recognizeImage as recognizeImageText, recognizeDocumentImage} from './services/ocrRuntime';
export type {DocumentOcrLayout} from './services/documentOcrPostProcess';
export {
    repairScannedDocumentRegion,
    type ScannedDocumentRegionBox,
    type ScannedDocumentRepairResult,
} from './services/backgroundRepairPipeline';
export type {OcrLine} from '@/src/shared/image/types';
