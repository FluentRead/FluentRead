/**
 * @file src/ui/interfaceSkinCssQuery.d.ts
 * 文件职责：为按需 craft 皮肤 CSS 切片查询参数导入提供 TypeScript 单通配符环境模块声明。
 * 主要内容：声明匹配 `@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=*` 的构建期虚拟样式切片模块，使 `interfaceSkinStyles.ts` 通过 `vue-tsc` 严格类型检查。
 * 模块边界：纯编译期类型声明文件，不与运行时模块同名，不包含可执行代码。
 */
declare module '@/src/ui/styles/interface-skins/popup-skins-themes.css?skin=*' {}
