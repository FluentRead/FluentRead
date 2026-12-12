/**
 * @file entrypoints/pdfLayoutWorker.ts
 * 文件职责：声明 PDF 页面版面分析与内容流剥离的独立 WXT 模块 Worker 构建入口。
 * 主要内容：绑定 app 组合层导出的 PDF 纯计算 Worker 启动函数，供文档翻译页的 4-Worker 池按扩展根路径加载。
 * 模块边界：仅声明 WXT unlisted script 入口，不实现 PDF 解析、版面聚类或界面状态管理。
 */
import {startPdfLayoutWorkerApp} from '@/src/app/document-translation/pdfLayoutWorker';
export default defineUnlistedScript(() => startPdfLayoutWorkerApp());
