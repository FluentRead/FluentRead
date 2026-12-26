/**
 * @file src/features/reading-assistant/types.ts
 * 文件职责：声明划词阅读卡与后台 Harness 之间的可序列化请求和回答契约。
 * 主要内容：复用并重导出 src/core/harness/readingProtocol 中的选区快照、近期问答、流式增量、持久会话及追问锚点类型，保持既有 feature 导入路径兼容。
 * 模块边界：这里只重导出类型，页面负责捕获用户选中的正文，后台负责校验、模型请求和内核运行。
 */
export type {
    ReadingProgress,
    ReadingRequest,
    ReadingResponse,
    ReadingSelection,
    ReadingStreamMessage,
    ReadingTurn,
} from '@/src/core/harness/readingProtocol';
