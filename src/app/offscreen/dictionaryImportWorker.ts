/**
 * @file src/app/offscreen/dictionaryImportWorker.ts
 * 文件职责：提供离线词典导入 Worker 的静态应用组合出口，让 WXT 独立脚本入口无需直接依赖 feature 内部实现。
 * 主要内容：公开转出词典导入 Worker 启动函数 startDictionaryImportWorkerApp，复用共享模块 Worker 构建组与基础依赖块。
 * 模块边界：本文件仅做纯类型与函数静态重导出，不读取配置、不解析词典文件、不访问 IndexedDB 或浏览器存储状态。
 */
export {startDictionaryImportWorker as startDictionaryImportWorkerApp} from '@/src/features/selection-translation/dictionary/importWorker';
