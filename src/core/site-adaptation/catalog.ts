/**
 * @file src/core/site-adaptation/catalog.ts
 * 文件职责：静态组装 FluentRead 自有网站适配目录，让构建产物、设置预览和候选引擎使用同一份 JSON。
 * 主要内容：合并已经建立回归契约的专用规则、分类网站规则与单层结构模板，导出版本化内置规则包、受保护核心专站标识集合与基于 HostnameSuffixIndex 的内置规则索引构造器。
 * 模块边界：仅依赖数据、纯内存索引与领域类型，不读取用户配置、不联网更新目录，也不在导入时操作 DOM。
 */
import established from './catalog/established.json';
import websites from './catalog/websites.json';
import profiles from './catalog/profiles.json';
import {HostnameSuffixIndex, type IndexedSiteRuleEntry} from './hostIndex';
import type {TranslationSiteAdapter} from '@/src/core/translation/types';
import type {SiteRulePack} from './types';

function deepFreeze(value: unknown): void {
    if (typeof value !== 'object' || value === null) return;
    for (const key of Object.keys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor && !descriptor.get) deepFreeze(descriptor.value);
    }
    Object.freeze(value);
}

/** 内置包与用户导出的包遵循相同契约；新增网站只需修改 JSON 并补充验证。 */
export const builtinSiteRulePack = Object.freeze({
    version: 1,
    profiles,
    rules: [...established, ...websites],
}) as SiteRulePack;
deepFreeze(builtinSiteRulePack);

/** 核心已建立回归契约的内置专站规则 ID 集合；社区 L4 订阅源禁止覆盖这些受保护核心规则。 */
export const builtinProtectedRuleIds: ReadonlySet<string> = new Set(
    (established as ReadonlyArray<{id: string}>).map((rule) => rule.id),
);

/** 为内置目录构建按主机名后缀倒排的惰性索引，调用方按需注入单条规则编译器。 */
export function createBuiltinSiteRuleIndex(
    compileEntry: (entry: IndexedSiteRuleEntry) => TranslationSiteAdapter,
): HostnameSuffixIndex {
    const entries: IndexedSiteRuleEntry[] = builtinSiteRulePack.rules.map((rule, order) => ({
        order,
        rule,
        pack: builtinSiteRulePack,
        isBuiltin: true,
    }));
    return new HostnameSuffixIndex(entries, compileEntry);
}
