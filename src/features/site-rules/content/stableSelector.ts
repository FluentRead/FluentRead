/**
 * @file src/features/site-rules/content/stableSelector.ts
 * 文件职责：为页面元素生成稳定、可读、尽量短且在当前文档中唯一指向该元素的 CSS 选择器，供网站规则的 `+`/`-` 补丁引用。
 * 主要内容：按 data-testid 类测试属性、语义 id、aria-label、稳定 class、标签加 nth-of-type 的优先级构造单节点片段，识别并跳过 Tailwind 工具类、CSS Modules/styled-components/Emotion 哈希类、框架生成 id 与 FluentRead 自身注入的类名，自下而上追加子组合符片段直到选择器唯一，并统计选择器在页面上的命中数。
 * 模块边界：只读 DOM 查询，不修改页面、不注入样式、不穿透 Shadow Root（选择器只在元素所在的文档或 ShadowRoot 内有效）；拾取交互与补丁写入由 ruleElementPicker.ts 与调用方负责。
 */

const TEST_ATTRIBUTES = ['data-testid', 'data-test-id', 'data-test', 'data-qa', 'data-cy'] as const;
const MAX_ATTRIBUTE_VALUE_LENGTH = 80;
const MAX_STABLE_CLASSES = 2;
const MAX_DEPTH = 24;

const UTILITY_WORDS = new Set([
    'flex', 'grid', 'block', 'hidden', 'inline', 'relative', 'absolute', 'fixed', 'sticky', 'static', 'truncate', 'underline',
]);
const UTILITY_PREFIX = /^-?(?:m|p|w|h|px|py|mx|my|mt|mb|ml|mr|pt|pb|pl|pr|text|bg|flex|grid|gap|border|rounded|items|justify|space|min|max|inset|z|opacity|shadow|overflow|leading|tracking|cursor|transition|duration|ease|ring|fill|stroke)-[\w./%-]+$/u;
const GENERATED_PREFIX = /^(?:css|sc|jsx|svelte|astro|emotion|styled|chakra|fr|fluent|fluentread)-/iu;

/** 不可跨版本复用的 token：变体/任意值工具类、哈希后缀、框架生成前缀、极短压缩名、混合字母数字的随机串。 */
function isVolatileToken(token: string): boolean {
    return token.length <= 2
        || /[:[\]/#%!@()]/u.test(token)
        || UTILITY_WORDS.has(token)
        || UTILITY_PREFIX.test(token)
        || GENERATED_PREFIX.test(token)
        || /__[\w-]{4,}$/u.test(token)
        || /^(?=[^-_]*\d)(?=[^-_]*[a-z])[a-z0-9]{6,}$/iu.test(token);
}

function isStableId(id: string): boolean {
    return /^[A-Za-z][\w-]*$/u.test(id) && !isVolatileToken(id) && !/\d{3,}/u.test(id);
}

function escapeIdentifier(value: string): string {
    return value.replace(/[^\w-]/gu, (char) => `\\${char}`).replace(/^(\d)/u, '\\3$1 ').replace(/^-(?=\d|$)/u, '\\-');
}

function quoteAttribute(value: string): string | null {
    // eslint-disable-next-line no-control-regex
    if (value === '' || value.length > MAX_ATTRIBUTE_VALUE_LENGTH || /[\u0000-\u001f\u007f]/u.test(value)) return null;
    return `"${value.replace(/["\\]/gu, '\\$&')}"`;
}

function stableClasses(element: Element): string[] {
    return [...element.classList].filter((name) => !isVolatileToken(name)).slice(0, MAX_STABLE_CLASSES);
}

function describeElement(element: Element): string {
    const tag = escapeIdentifier(element.localName);
    for (const attribute of TEST_ATTRIBUTES) {
        const quoted = quoteAttribute(element.getAttribute(attribute) ?? '');
        if (quoted) return `[${attribute}=${quoted}]`;
    }
    const id = element.getAttribute('id');
    if (id && isStableId(id)) return `#${escapeIdentifier(id)}`;
    const label = quoteAttribute(element.getAttribute('aria-label') ?? '');
    if (label) return `${tag}[aria-label=${label}]`;
    const classes = stableClasses(element);
    const base = `${tag}${classes.map((name) => `.${escapeIdentifier(name)}`).join('')}`;
    const parent = element.parentElement;
    if (!parent) return base;
    const ambiguous = [...parent.children].filter((sibling) => sibling.matches(base)).length > 1;
    if (!ambiguous) return base;
    const index = [...parent.children].filter((sibling) => sibling.localName === element.localName).indexOf(element) + 1;
    return `${base}:nth-of-type(${index})`;
}

/** 统计选择器在作用域内的命中数；语法无效时返回 0。 */
export function countSelectorMatches(selector: string, scope: ParentNode = document): number {
    try {
        return scope.querySelectorAll(selector).length;
    } catch {
        return 0;
    }
}

/**
 * 生成指向元素的稳定选择器：自下而上追加片段直到在作用域内唯一；
 * 到达作用域根（文档根或 ShadowRoot 宿主）仍不唯一时返回完整路径，调用方可通过命中数提示用户。
 */
export function generateStableSelector(element: Element): string {
    const scope = element.getRootNode() as ParentNode;
    const segments: string[] = [];
    let current: Element | null = element;
    for (let depth = 0; current && depth < MAX_DEPTH; depth += 1) {
        segments.unshift(describeElement(current));
        const selector = segments.join(' > ');
        if (countSelectorMatches(selector, scope) === 1 && scope.querySelector(selector) === element) return selector;
        current = current.parentElement;
    }
    return segments.join(' > ');
}
