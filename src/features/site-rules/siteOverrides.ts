/**
 * @file src/features/site-rules/siteOverrides.ts
 * 文件职责：保留网站规则 feature 下的按站点/路径覆盖公共入口，让设置界面、拾取器提交流程与页面生命周期代码通过业务语义路径读取统一的覆盖解析实现。
 * 主要内容：完整再导出 src/core/site-rules/siteOverrides 中的覆盖类型、模式规范化、最具体优先解析、压缩回继承、不可变写入与选择器补丁并入站点适配设置等纯函数，不定义第二套规则或状态。
 * 模块边界：这是单向门面，不读取 location、配置或存储；覆盖算法权威实现位于 core，browser.storage.local 持久化由 siteOverrideStorage.ts 承担。
 */
/** 网站规则 feature 对站点覆盖纯算法的公开出口。 */
export * from '@/src/core/site-rules/siteOverrides';
