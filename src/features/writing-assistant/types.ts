/**
 * @file src/features/writing-assistant/types.ts
 * 文件职责：定义写作面板与后台之间有界、无凭据的流式消息协议。
 * 主要内容：复用并重导出 src/core/harness/writingProtocol 中的请求、响应、错误码与流式事件类型，保持既有 feature 导入路径兼容。
 * 模块边界：仅重导出纯类型契约，页面不能通过请求覆盖后台密钥或服务地址。
 */
export type {
    WritingErrorCode,
    WritingProgress,
    WritingRequest,
    WritingRequestPurpose,
    WritingResponse,
    WritingStreamMessage,
} from '@/src/core/harness/writingProtocol';
