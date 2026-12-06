/**
 * @file src/services/harness/learningMemory.ts
 * 文件职责：为 harness 服务层与既有测试保留长期学习笔记领域契约的稳定兼容重导出入口。
 * 主要内容：转发 core/harness/learningMemory 的全部容量常量、记忆接口、错误类型与输入校验函数，确保 platform 仓储只向下依赖 core。
 * 模块边界：纯重导出门面，不持有业务逻辑、存储状态或网络调用；核心定义位于 src/core/harness/learningMemory.ts。
 */
export * from '@/src/core/harness/learningMemory';
