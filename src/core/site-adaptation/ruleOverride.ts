/**
 * @file src/core/site-adaptation/ruleOverride.ts
 * 文件职责：把站点适配规则展开为独立可编译的配方，并解析个人/订阅覆盖规则相对继承规则的整条替换或 `+`/`-` 差分补丁。
 * 主要内容：合并共享模板与规则自身的选择器（resolveRecipe、resolveSiteRule），识别覆盖规则中的差分前缀并在同标识继承规则上逐字段打补丁（resolveSiteRuleOverride），记录由内置规则差分生成的规则以保留内置专站保护。
 * 模块边界：纯数据转换，不依赖 DOM、适配器编译器、存储或网络，可同时被内容脚本编译路径和订阅合并路径复用；不负责 URL 匹配与适配器构造。
 */

import {patchRecipe, recipeHasSelectorPatch} from './selectorPatch';
import type {SiteContentRule, SiteRecipe, SiteRule, SiteRulePack} from './types';

function unique<T>(items: readonly T[], key: (item: T) => string): T[] {
    const seen = new Set<string>();
    return items.filter((item) => {
        const identity = key(item);
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
    });
}

export function resolveRecipe(pack: SiteRulePack, rule: SiteRule): SiteRecipe {
    const profile = rule.profile ? pack.profiles?.[rule.profile] : undefined;
    // 专站选择器必须先于宽泛的 profile 规则。两者都匹配同一正文节点时，
    // 由专站决定 atomic/splitOnBr，否则 profile 的 main p 会吞掉专站决策。
    const content = unique([...(rule.content ?? []), ...(profile?.content ?? [])],
        (item: SiteContentRule) => JSON.stringify([item.css, item.resolve ?? 'self', item.atomic ?? true, item.splitOnBr ?? false, item.key ?? '']));
    const result: SiteRecipe = {mode: rule.mode ?? profile?.mode ?? 'augment', content};
    for (const key of ['protect', 'exclude', 'watchIgnore', 'forceTranslate', 'omit', 'literalLabels', 'literalTokens'] as const) {
        result[key] = [...new Set([...(profile?.[key] ?? []), ...(rule[key] ?? [])])];
    }
    return result;
}

/** 展开为可独立编辑的规则，不保留对原包模板的隐式依赖。 */
export function resolveSiteRule(pack: SiteRulePack, rule: SiteRule): SiteRule {
    const {profile: _profile, ...standalone} = rule;
    const recipe = resolveRecipe(pack, rule);
    const resolved: SiteRule = {...standalone, mode: recipe.mode};
    // JSON 的可选列表应省略空值，展开后的规则也能通过相同解析边界。
    for (const key of ['content', 'protect', 'exclude', 'watchIgnore', 'forceTranslate', 'omit', 'literalLabels', 'literalTokens'] as const) {
        if (recipe[key]!.length) Object.assign(resolved, {[key]: recipe[key]});
        else delete resolved[key];
    }
    return JSON.parse(JSON.stringify(resolved)) as SiteRule;
}

/** 差分补丁覆盖时用于定位被继承规则的最低层来源。 */
export interface SiteRuleOverrideBase {
    readonly pack: SiteRulePack;
    readonly rule: SiteRule;
    readonly isBuiltin: boolean;
}

/** 由内置规则差分生成的覆盖规则：保留内置命令式专站保护，因为补丁只调整选择器而非替换专站实现。 */
const builtinInheritingRules = new WeakSet<SiteRule>();

/** 判断规则是否由内置规则差分生成，编译时需保留内置命令式专站保护。 */
export function isBuiltinInheritingRule(rule: SiteRule): boolean {
    return builtinInheritingRules.has(rule);
}

/**
 * 解析覆盖规则：无 `+`/`-` 前缀时原样返回（整条替换，兼容旧行为）；
 * 含前缀时把各选择器字段作为补丁应用在同标识的继承规则之上，返回不再含前缀、可独立编译的规则，
 * 使官方或订阅规则包更新后个人微调仍自动叠加在最新选择器上。
 */
export function resolveSiteRuleOverride(
    pack: SiteRulePack,
    rule: SiteRule,
    findBase: (id: string) => SiteRuleOverrideBase | undefined,
): SiteRule {
    const profile = rule.profile ? pack.profiles?.[rule.profile] : undefined;
    if (!recipeHasSelectorPatch(rule) && !recipeHasSelectorPatch(profile)) return rule;
    const base = findBase(rule.id);
    const resolved = resolveSiteRule(pack, rule);
    const patched = patchRecipe(base && resolveSiteRule(base.pack, base.rule), {...resolved, mode: rule.mode ?? profile?.mode});
    const result: SiteRule = {...resolved, mode: patched.mode ?? 'augment'};
    for (const key of ['content', 'protect', 'exclude', 'watchIgnore', 'forceTranslate', 'omit', 'literalLabels', 'literalTokens'] as const) {
        if (patched[key].length) Object.assign(result, {[key]: patched[key]});
        else delete result[key];
    }
    // focus 模式必须有内容目标；补丁清空全部目标时退回增强模式，避免整站失去翻译。
    if (result.mode === 'focus' && !result.content) result.mode = 'augment';
    if (base?.isBuiltin) builtinInheritingRules.add(result);
    return result;
}

