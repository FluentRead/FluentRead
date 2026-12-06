/**
 * @file src/services/harness/sessionTypes.ts
 * 文件职责：为 harness 服务层与外部消费者保留阅读会话类型合同的稳定兼容重导出入口。
 * 主要内容：转发 core/harness/sessionTypes 的会话、问答 turn、摘要、代次令牌与存储端口类型声明，避免 platform 层向上依赖 services。
 * 模块边界：纯类型重导出门面，无任何运行时代码或存储依赖；原始类型定义归属 src/core/harness/sessionTypes.ts。
 */
export type * from '@/src/core/harness/sessionTypes';
