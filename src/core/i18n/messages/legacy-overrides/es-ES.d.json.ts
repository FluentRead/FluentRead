/**
 * @file src/core/i18n/messages/legacy-overrides/es-ES.d.json.ts
 * 文件职责：为 es-ES 的历史覆盖文案 JSON 目录提供轻量静态类型声明，避免 TypeScript 深层字面量推断造成类型检查耗时与内存膨胀。
 * 主要内容：声明对应语言的键值对只读映射，服务于多语界面消息汇总（es-ES.json）。
 * 模块边界：仅作为编译期 JSON 类型声明文件，不生成任何运行时代码或改变多语词条内容。
 */
declare const messages: Readonly<Record<string, string>>;
export default messages;
