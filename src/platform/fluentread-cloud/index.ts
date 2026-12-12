/**
 * @file src/platform/fluentread-cloud/index.ts
 * 文件职责：聚合导出 FluentRead 云同步平台层的协议类型、客户端加密原语、本地密钥留存仓库与后台 HTTP 客户端。
 * 主要内容：提供单一入口供 services/config 与后台组装层引用，避免上层深入引用平台内部子文件路径。
 * 模块边界：仅做桶导出，不包含运行时副作用、状态或逻辑。
 */
export * from './types';
export * from './vaultCrypto';
export * from './vaultKeyStore';
export * from './client';
