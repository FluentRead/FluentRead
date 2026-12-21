/**
 * @file src/services/translation/promptBlocks.ts
 *
 * 文件职责：构造按 LLM 提示词缓存稳定性排序的指令块与 Anthropic Messages 缓存断点载荷，确保整页共享前缀逐字节一致且代理端点安全兼容。
 * 主要内容：导出 PROMPT_BLOCK_SEPARATOR、joinPromptSections、joinPromptBlocks、buildOrderedPromptBlocks、isOfficialAnthropicEndpoint、buildClaudeSystemPayload 与 buildClaudeUserContent，按静态规则、页面稳定上下文、动态每批规则、命中术语表与已替换任务正文顺序拼装，省略空块并在官方 Anthropic 端点安全附加 ephemeral cache_control。
 * 模块边界：本文件为翻译服务层纯函数模块，不读取全局配置、不发起网络请求、不接触 DOM 或第三方代理私有字段；供 templates 与 claude 适配器共用。
 */

export const PROMPT_BLOCK_SEPARATOR = '\n\n';

export interface CacheablePromptBlock {
    readonly text: string;
    readonly cache: true;
}

export interface DynamicPromptBlock {
    readonly text: string;
    readonly cache: false;
}

export type PromptBlock = CacheablePromptBlock | DynamicPromptBlock;

export interface OrderedPromptBlocksInput {
    readonly staticRules?: readonly (string | null | undefined)[];
    readonly pageContext?: string | null;
    readonly dynamicContext?: string | null;
    readonly dynamicRules?: readonly (string | null | undefined)[];
    readonly glossaryBlock?: string | null;
    readonly userTask?: string | null;
}

export interface ClaudeTextContentBlock {
    readonly type: 'text';
    readonly text: string;
    readonly cache_control?: {readonly type: 'ephemeral'};
}

/** 仅拼接非空片段，未启用特性的空块会被完全省略以保持缓存前缀逐字节稳定。 */
export function joinPromptSections(...sections: readonly (string | null | undefined)[]): string {
    return sections
        .filter((section): section is string => typeof section === 'string' && section.trim().length > 0)
        .join(PROMPT_BLOCK_SEPARATOR);
}

/** 将有序提示词块连接为单段文本，供自动前缀缓存或纯文本协议消费。 */
export function joinPromptBlocks(blocks: readonly PromptBlock[]): string {
    return blocks.map(block => block.text).join(PROMPT_BLOCK_SEPARATOR);
}

/**
 * 按缓存稳定性构造有序提示词块：
 * [页面级静态规则] -> [页面级稳定上下文] -> [每批动态参考上下文] -> [单批动态标记/占位保护规则] -> [当前命中术语] -> [已替换变量的任务正文]。
 */
export function buildOrderedPromptBlocks(input: OrderedPromptBlocksInput): PromptBlock[] {
    const blocks: PromptBlock[] = [];
    const staticRulesText = joinPromptSections(...(input.staticRules ?? []));
    if (staticRulesText) blocks.push({text: staticRulesText, cache: true});

    const pageContextText = joinPromptSections(input.pageContext);
    if (pageContextText) blocks.push({text: pageContextText, cache: true});

    const dynamicContextText = joinPromptSections(input.dynamicContext);
    if (dynamicContextText) blocks.push({text: dynamicContextText, cache: false});

    const dynamicRulesText = joinPromptSections(...(input.dynamicRules ?? []));
    if (dynamicRulesText) blocks.push({text: dynamicRulesText, cache: false});

    const glossaryText = joinPromptSections(input.glossaryBlock);
    if (glossaryText) blocks.push({text: glossaryText, cache: false});

    const userTaskText = joinPromptSections(input.userTask);
    if (userTaskText) blocks.push({text: userTaskText, cache: false});

    return blocks;
}

/** 仅官方 Anthropic HTTPS 端点自动附加 cache_control，避免第三方兼容代理因未知字段返回 400。 */
export function isOfficialAnthropicEndpoint(url: string): boolean {
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' && parsed.hostname === 'api.anthropic.com';
    } catch {
        return false;
    }
}

/** 为官方 Claude Messages API 的稳定 system 前缀附加 ephemeral 缓存断点；非官方代理保留纯字符串。 */
export function buildClaudeSystemPayload(
    system: string,
    enablePromptCache: boolean,
): string | ClaudeTextContentBlock[] {
    if (!enablePromptCache || !system.trim()) return system;
    return [{type: 'text', text: system, cache_control: {type: 'ephemeral'}}];
}

/** 为官方 Claude Messages API 将页面级可缓存前缀与动态每批正文拆分为内容块，无稳定前缀时保持纯字符串。 */
export function buildClaudeUserContent(
    blocks: readonly PromptBlock[],
    enablePromptCache: boolean,
): string | ClaudeTextContentBlock[] {
    if (!enablePromptCache) return joinPromptBlocks(blocks);
    const cacheableParts: string[] = [];
    const dynamicParts: string[] = [];
    for (const block of blocks) {
        if (block.text.trim().length === 0) continue;
        (block.cache ? cacheableParts : dynamicParts).push(block.text);
    }
    if (cacheableParts.length === 0) return joinPromptBlocks(blocks);
    const result: ClaudeTextContentBlock[] = [{
        type: 'text',
        text: cacheableParts.join(PROMPT_BLOCK_SEPARATOR),
        cache_control: {type: 'ephemeral'},
    }];
    if (dynamicParts.length > 0) result.push({type: 'text', text: dynamicParts.join(PROMPT_BLOCK_SEPARATOR)});
    return result;
}
