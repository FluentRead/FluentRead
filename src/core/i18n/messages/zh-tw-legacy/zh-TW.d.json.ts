/**
 * @file src/core/i18n/messages/zh-tw-legacy/zh-TW.d.json.ts
 * 文件职责：为繁体中文历史文案 JSON 目录提供轻量静态类型声明，避免 TypeScript 深层字面量推断造成编译耗时与内存膨胀。
 * 主要内容：声明 zh-tw-legacy/zh-TW.json 的键值对只读映射结构。
 * 模块边界：仅作为编译期 JSON 类型声明文件，不生成任何运行时代码或修改翻译内容。
 */
declare const messages: Readonly<Record<string, string>>;
export default messages;
