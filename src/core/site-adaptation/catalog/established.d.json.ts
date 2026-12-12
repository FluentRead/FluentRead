/**
 * @file src/core/site-adaptation/catalog/established.d.json.ts
 * 文件职责：为内置成熟站点适配规则目录（established.json）提供轻量静态类型声明，避免 TypeScript 深层推断大型规则数组。
 * 主要内容：声明 established.json 导出的 SiteRule 规则列表类型。
 * 模块边界：仅作为编译期 JSON 类型声明服务于站点适配目录加载，不生成运行时代码。
 */
import type {SiteRule} from '../types';
declare const rules: SiteRule[];
export default rules;
