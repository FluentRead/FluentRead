/**
 * @file src/services/personal-corrections/store.ts
 * 文件职责：为 services 及既有调用方保留个人校订仓库端口与有限撤销快照的稳定兼容出口。
 * 主要内容：直接重导出 core/personal-corrections/store 的全部快照类型、存储端口契约与校验函数，消除 platform 仓储反向依赖 services 层的倒挂。
 * 模块边界：纯重导出门面，不包含独立实现或运行时状态；核心领域契约归属 src/core/personal-corrections/store.ts。
 */
export * from '@/src/core/personal-corrections/store';
