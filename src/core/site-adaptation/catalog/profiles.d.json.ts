/**
 * @file src/core/site-adaptation/catalog/profiles.d.json.ts
 * 文件职责：为内置站点适配配置文件目录（profiles.json）提供轻量静态类型声明，避免 TypeScript 深层推断大型配置映射。
 * 主要内容：声明 profiles.json 导出的站点 Profile 字典结构类型。
 * 模块边界：仅作为编译期 JSON 类型声明服务于站点适配目录加载，不生成运行时代码。
 */
import type {SiteRecipe} from '../types';
declare const profiles: Record<string, SiteRecipe>;
export default profiles;
