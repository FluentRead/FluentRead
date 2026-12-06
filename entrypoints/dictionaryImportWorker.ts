/**
 * @file entrypoints/dictionaryImportWorker.ts
 * 文件职责：声明离线词典解析与索引导入的独立 WXT 模块 Worker 构建入口。
 * 主要内容：绑定 app 组合层导出的词典导入 Worker 启动函数，使设置页按扩展根路径创建共享 ESM 依赖块的 Worker。
 * 模块边界：仅声明 WXT unlisted script 入口，不实现词典格式解析、数据库写入或界面状态管理。
 */
import {startDictionaryImportWorkerApp} from '@/src/app/offscreen/dictionaryImportWorker';
export default defineUnlistedScript(() => startDictionaryImportWorkerApp());
