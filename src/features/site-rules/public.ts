/**
 * @file src/features/site-rules/public.ts
 * 文件职责：提供网站规则 feature 的稳定公共出口，让设置界面、内容脚本组合根和消息运行时无需了解内部目录即可使用规则元素拾取器、站点覆盖解析与持久化。
 * 主要内容：再导出启动/查询规则元素拾取器及其结果类型、站点覆盖解析与压缩函数、覆盖的 browser.storage.local 读写入口，以及把选择器补丁并入站点适配个人规则的 upsertSelectorPatchRule。
 * 模块边界：纯 barrel，不创建监听器、不读取配置也不发起请求；所有副作用只发生在调用导出的函数之后，域名匹配算法仍通过 domain.ts 单独导出。
 */
export {
    buildPickSelectorPatch,
    isRuleElementPickerActive,
    startRuleElementPicker,
    type RuleElementPickAction,
    type RuleElementPickerHandle,
    type RuleElementPickerLabels,
    type RuleElementPickerOptions,
    type RuleElementPickResult,
} from './content/ruleElementPicker';
export * from './siteOverrides';
export {loadSiteOverrides, saveSiteOverrides, SITE_OVERRIDES_STORAGE_KEY, updateSiteOverride} from './siteOverrideStorage';
export {upsertSelectorPatchRule, type SiteSelectorPatch} from '@/src/core/site-adaptation/customPatchRule';
