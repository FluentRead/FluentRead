/**
 * @file src/app/document-translation/pdfLayoutWorker.ts
 * 文件职责：提供 PDF 纯计算 Worker 的静态应用组合出口，让 WXT 独立脚本入口无需直接依赖 feature 内部实现。
 * 主要内容：公开转出 PDF 版面聚类与内容流剥离 Worker 启动函数 startPdfLayoutWorkerApp，复用共享模块 Worker 构建组。
 * 模块边界：仅做静态函数重导出，不加载 PDF.js、不访问 DOM 或浏览器存储。
 */
export {startPdfLayoutWorker as startPdfLayoutWorkerApp} from '@/src/features/document-translation/services/pdfLayout.worker';
