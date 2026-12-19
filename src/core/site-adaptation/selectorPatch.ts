/**
 * @file src/core/site-adaptation/selectorPatch.ts
 * 文件职责：实现站点适配规则的 `+ 选择器` / `- 选择器` 差分补丁合并，让个人覆盖只记录相对官方或订阅规则的增删，而不是冻结一份过期副本。
 * 主要内容：解析带加减前缀的选择器条目，按顺序对继承的选择器列表追加（去重）或剔除，静默丢弃语法非法的追加项且不影响其余条目；对 content 内容目标按选择器增删，把多段补丁规整为每个选择器仅保留最终动作的显式前缀列表（composeSelectorPatches），并把整份配方（protect、exclude、omit 等列表）逐字段合并，没有前缀的列表保持整体替换以兼容旧规则。
 * 模块边界：纯数据转换，不读取 DOM、存储或网络；语法检查仅做括号/引号/组合符结构校验，并在运行环境提供 CSS.supports 时追加浏览器级校验，规则匹配与编译仍归 compiler.ts。
 */

import type {SiteContentRule, SiteRecipe} from './types';

export type SelectorPatchAction = 'add' | 'remove';

export interface SelectorPatchOperation {
    readonly action: SelectorPatchAction;
    readonly selector: string;
}

export type SelectorValidator = (selector: string) => boolean;

export const SITE_RECIPE_LIST_KEYS = ['protect', 'exclude', 'watchIgnore', 'forceTranslate', 'omit', 'literalLabels', 'literalTokens'] as const;

/** 选择器不可能以 + 或 - 作为合法首字符，因此前缀不会与真实选择器混淆。 */
export function isSelectorPatchEntry(entry: string): boolean {
    const first = entry.trimStart()[0];
    return first === '+' || first === '-';
}

export function hasSelectorPatch(entries: readonly string[] | undefined): boolean {
    return entries?.some(isSelectorPatchEntry) ?? false;
}

/** 去掉补丁前缀，供只关心选择器正文的校验使用；无前缀时仅修剪空白。 */
export function stripSelectorPatchPrefix(entry: string): string {
    const text = entry.trim();
    return isSelectorPatchEntry(text) ? text.slice(1).trim() : text;
}

/** 单遍扫描括号、引号与转义，同时记录顶层逗号，供结构校验和浏览器逐项校验共用。 */
function splitSelectorParts(selector: string): string[] | null {
    const parts: string[] = [];
    const closers: string[] = [];
    let quote = '';
    let start = 0;
    for (let index = 0; index < selector.length; index += 1) {
        const char = selector[index]!;
        if (char === '\\') {
            if (index === selector.length - 1) return null;
            index += 1;
        } else if (quote) {
            if (char === quote) quote = '';
        } else if (char === '"' || char === "'") {
            quote = char;
        } else if (char === '(' || char === '[') {
            closers.push(char === '(' ? ')' : ']');
        } else if (char === ')' || char === ']') {
            if (closers.pop() !== char) return null;
        } else if (char === ',' && closers.length === 0) {
            parts.push(selector.slice(start, index).trim());
            start = index + 1;
        }
    }
    if (quote || closers.length > 0) return null;
    parts.push(selector.slice(start).trim());
    return parts;
}

/**
 * 判断追加项是否可作为选择器使用：拒绝控制字符、声明块字符、悬空组合符与空列表项，
 * 并在运行环境支持时交给浏览器的 CSS.supports 做最终语法裁决。
 */
export function isValidSelectorSyntax(selector: string): boolean {
    if (/[\u0000-\u001f\u007f{};]/u.test(selector)) return false;
    const parts = splitSelectorParts(selector.trim());
    if (!parts || parts.some((part) => part === '' || /^[>+~]|[>+~]$/u.test(part))) return false;
    const supports = (globalThis as {CSS?: {supports?: (condition: string) => boolean}}).CSS?.supports;
    return typeof supports !== 'function' || parts.every((part) => supports.call(globalThis.CSS, `selector(${part})`));
}

/**
 * 解析补丁条目：`+` 追加、`-` 剔除，无前缀条目沿用上一个动作（起始为追加），与 Kiss Translator 的合并口径一致。
 * 剔除只做精确字符串匹配，因此不要求语法合法；追加项必须通过 validate。
 */
export function parseSelectorPatch(
    entries: readonly string[],
    validate: SelectorValidator = isValidSelectorSyntax,
): SelectorPatchOperation[] {
    const operations: SelectorPatchOperation[] = [];
    let action: SelectorPatchAction = 'add';
    for (const entry of entries) {
        let selector = entry.trim();
        if (selector.startsWith('+')) {
            action = 'add';
            selector = selector.slice(1).trim();
        } else if (selector.startsWith('-')) {
            action = 'remove';
            selector = selector.slice(1).trim();
        }
        if (selector !== '' && (action !== 'add' || validate(selector))) operations.push({action, selector});
    }
    return operations;
}

/**
 * 合并单个选择器列表：覆盖项含任一前缀时按顺序把补丁应用到继承列表上；
 * 无前缀时整体替换（去重）；未声明覆盖则原样继承。
 */
export function mergeSelectorList(
    base: readonly string[] | undefined,
    override: readonly string[] | undefined,
    validate: SelectorValidator = isValidSelectorSyntax,
): string[] {
    if (override === undefined) return [...new Set(base ?? [])];
    if (!hasSelectorPatch(override)) return [...new Set(override)];
    const selectors = new Set(base ?? []);
    for (const {action, selector} of parseSelectorPatch(override, validate)) {
        if (action === 'add') selectors.add(selector);
        else selectors.delete(selector);
    }
    return [...selectors];
}

/** 把按顺序到来的多段补丁规整为显式前缀条目，每个选择器只保留最后一次动作，非法追加项被丢弃。 */
export function composeSelectorPatches(...lists: readonly (readonly string[])[]): string[] {
    const finalActions = new Map<string, SelectorPatchAction>();
    for (const list of lists) {
        for (const {action, selector} of parseSelectorPatch(list)) {
            finalActions.delete(selector);
            finalActions.set(selector, action);
        }
    }
    return [...finalActions].map(([selector, action]) => `${action === 'add' ? '+' : '-'} ${selector}`);
}

function cloneContent(items: readonly SiteContentRule[] | undefined): SiteContentRule[] {
    return (items ?? []).map((item) => ({...item, css: [...item.css]}));
}

function contentCssKeys(items: readonly SiteContentRule[]): Set<string> {
    const keys = new Set<string>();
    for (const item of items) {
        for (const css of item.css) keys.add(css);
    }
    return keys;
}

function removeContentSelector(items: SiteContentRule[], selector: string): SiteContentRule[] {
    return items
        .map((item) => ({...item, css: item.css.filter((css) => css !== selector)}))
        .filter((item) => item.css.length > 0);
}

/**
 * 合并内容目标：覆盖项任一 css 带前缀时，剔除会从所有继承目标中移除对应选择器（清空的目标整体删除），
 * 追加会以该覆盖项的 resolve/atomic/splitOnBr/key 选项生成新目标；没有前缀则整体替换。
 */
export function mergeContentRules(
    base: readonly SiteContentRule[] | undefined,
    override: readonly SiteContentRule[] | undefined,
    validate: SelectorValidator = isValidSelectorSyntax,
): SiteContentRule[] {
    if (override === undefined) return cloneContent(base);
    if (!override.some((item) => hasSelectorPatch(item.css))) return cloneContent(override);
    let items = cloneContent(base);
    const known = contentCssKeys(items);
    for (const item of override) {
        const {css, ...options} = item;
        let pending: string[] = [];
        for (const {action, selector} of parseSelectorPatch(css, validate)) {
            if (action === 'add') {
                if (!known.has(selector)) {
                    known.add(selector);
                    pending.push(selector);
                }
            } else {
                known.delete(selector);
                items = removeContentSelector(items, selector);
                pending = pending.filter((value) => value !== selector);
            }
        }
        if (pending.length > 0) items.push({...options, css: pending});
    }
    return items;
}

/** 配方中任一选择器字段含 `+`/`-` 前缀即视为差分补丁。 */
export function recipeHasSelectorPatch(recipe: SiteRecipe | undefined): boolean {
    if (!recipe) return false;
    return SITE_RECIPE_LIST_KEYS.some((key) => hasSelectorPatch(recipe[key]))
        || (recipe.content?.some((item) => hasSelectorPatch(item.css)) ?? false);
}

/**
 * 把覆盖配方作为补丁应用到继承配方：每个选择器字段独立决定替换、补丁或继承；
 * 返回的配方不再含前缀，所有列表字段总是存在（可能为空）。
 */
export function patchRecipe(
    base: SiteRecipe | undefined,
    override: SiteRecipe,
    validate: SelectorValidator = isValidSelectorSyntax,
): Required<Omit<SiteRecipe, 'mode'>> & Pick<SiteRecipe, 'mode'> {
    const result = {
        mode: override.mode ?? base?.mode,
        content: mergeContentRules(base?.content, override.content, validate),
    } as Required<Omit<SiteRecipe, 'mode'>> & Pick<SiteRecipe, 'mode'>;
    for (const key of SITE_RECIPE_LIST_KEYS) result[key] = mergeSelectorList(base?.[key], override[key], validate);
    return result;
}
