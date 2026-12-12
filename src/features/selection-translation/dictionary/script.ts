/**
 * @file src/features/selection-translation/dictionary/script.ts
 * 文件职责：委托核心 QuickJS 安全沙箱解释用户词典转换脚本，与浏览器运行环境隔离并保持词典配额契约。
 * 主要内容：仅输入单词与已获取的 JSON，沿用词典长度/内存/栈/超时限制与兼容报错文案，修复脚本返回 undefined 导致的崩溃。
 * 模块边界：只做词典脚本向 src/core/sandbox 的薄适配与错误文案映射，不直接操作 QuickJS 句柄、网络或扩展 API。
 */

import {runQuickJsSandbox, SandboxError} from '@/src/core/sandbox';

const DICTIONARY_SCRIPT_LIMITS = Object.freeze({
    maxScriptLength: 16384,
    maxOutputLength: 65536,
    memoryLimitBytes: 16 * 1024 * 1024,
    maxStackSizeBytes: 256 * 1024,
    timeoutMs: 100,
});

export async function runDictionaryScript(script: string, word: string, data: unknown): Promise<unknown> {
    try {
        return await runQuickJsSandbox({
            script,
            params: ['word', 'data'],
            args: [word, data],
            filename: 'dictionary-recipe.js',
            limits: DICTIONARY_SCRIPT_LIMITS,
        });
    } catch (error) {
        if (error instanceof SandboxError) {
            if (error.code === 'SCRIPT_TOO_LARGE') throw new Error('Dictionary script is too large');
            if (error.code === 'OUTPUT_TOO_LARGE') throw new Error('Dictionary script output is too large');
            throw new Error('Dictionary script failed or exceeded its limits');
        }
        throw error;
    }
}
