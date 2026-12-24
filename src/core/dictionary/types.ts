/**
 * @file src/core/dictionary/types.ts
 * 文件职责：定义离线词典导入与本地仓储共享的纯数据类型契约。
 * 主要内容：声明 ImportedDictionaryEntry、ImportedDictionaryResource 与 ImportedDictionary 接口，解耦平台存储层与划词词典解析实现。
 * 模块边界：仅包含 TypeScript 纯类型定义，无运行时代码、无外部依赖，不读取数据库、配置或文件系统。
 */

export interface ImportedDictionaryEntry {
    key: string;
    word: string;
    html: string;
    definition: string;
    phonetic: string;
}

export interface ImportedDictionaryResource {
    path: string;
    bytes: Uint8Array;
}

export interface ImportedDictionary {
    name: string;
    format: string;
    entries: ImportedDictionaryEntry[];
    resources: ImportedDictionaryResource[];
    css: string;
}
