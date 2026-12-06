/**
 * @file src/services/harness/sessions.ts
 * 文件职责：为 harness 服务层及外部调用方保留会话规范化与过期判定函数的稳定兼容出口。
 * 主要内容：重导出 core/harness/sessions 的全部上限常量与纯校验函数，让 platform/storage 仓储直接依赖 core 层而不再反向引入 services。
 * 模块边界：纯重导出门面，不访问 IndexedDB、浏览器 API 或配置；核心规则实现位于 src/core/harness/sessions.ts。
 */
export * from '@/src/core/harness/sessions';
