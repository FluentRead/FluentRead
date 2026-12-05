/**
 * @file src/features/local-translation/offscreen/bergamotAdapter.ts
 * 文件职责：为轻量离线 NMT（Bergamot）提供与 WASM 二进制解耦的引擎适配器插槽、优先级队列调度与降级路径。
 * 主要内容：定义 BergamotTranslationRuntime 协议与默认未挂载保护、按 interactive/batch 优先级调度翻译请求、支持 plain 与 inline-markup 模式透传及运行时注入，在不向主仓库提交未验证二进制 .wasm 的前提下保证完整契约与零延迟降级。
 * 模块边界：仅负责 Bergamot 引擎的适配、状态管理与优先级编排，不加载远程脚本、不操作 DOM、不读取全局用户配置。
 */

import type {LocalTranslationFormat, LocalTranslationPriority} from '@/src/core/messaging/offscreen';

export interface BergamotTranslateInput {
    readonly text: string;
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
    readonly format?: LocalTranslationFormat;
    readonly priority?: LocalTranslationPriority;
}

export interface BergamotTranslateOutput {
    readonly text: string;
    readonly alignedMarkup: boolean;
    readonly engine: 'bergamot-wasm' | 'fallback';
    readonly elapsedMs: number;
}

export interface BergamotTranslationRuntime {
    readonly id: string;
    readonly supportsInlineMarkup: boolean;
    translate(input: BergamotTranslateInput): Promise<string>;
    dispose?(): Promise<void> | void;
}

export interface BergamotFallbackTranslator {
    (input: BergamotTranslateInput): Promise<string>;
}

export interface BergamotAdapterOptions {
    readonly runtime?: BergamotTranslationRuntime | null;
    readonly fallback?: BergamotFallbackTranslator;
    readonly now?: () => number;
}

export interface BergamotTranslationAdapter {
    readonly hasRuntime: () => boolean;
    readonly supportsInlineMarkup: () => boolean;
    attachRuntime(runtime: BergamotTranslationRuntime | null): void;
    translate(input: BergamotTranslateInput): Promise<BergamotTranslateOutput>;
    dispose(): Promise<void>;
}

interface QueuedTask {
    readonly priority: LocalTranslationPriority;
    readonly run: () => Promise<void>;
}

/**
 * 创建与具体 WASM 产物完全解耦的 Bergamot 适配器。
 * - 当外部注入了受信任的 Bergamot WASM 运行时时，优先走 interactive 抢占队列并保留行内标记；
 * - 当运行时未挂载时，通过确定性 fallback 或明确错误码安全降级，严禁依赖外部未验证二进制。
 */
export function createBergamotTranslationAdapter(options: BergamotAdapterOptions = {}): BergamotTranslationAdapter {
    let runtime: BergamotTranslationRuntime | null = options.runtime ?? null;
    const now = options.now ?? (() => Date.now());
    const queue: QueuedTask[] = [];
    let running = false;

    async function drain(): Promise<void> {
        if (running) return;
        running = true;
        try {
            while (queue.length > 0) {
                const interactiveIndex = queue.findIndex(item => item.priority === 'interactive');
                const nextIndex = interactiveIndex >= 0 ? interactiveIndex : 0;
                const task = queue.splice(nextIndex, 1)[0]!;
                await task.run();
            }
        } finally {
            running = false;
        }
    }

    function enqueue<T>(priority: LocalTranslationPriority, work: () => Promise<T>): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            queue.push({
                priority,
                run: async () => {
                    try {
                        resolve(await work());
                    } catch (error) {
                        reject(error);
                    }
                },
            });
            void drain();
        });
    }

    return {
        hasRuntime: () => runtime !== null,
        supportsInlineMarkup: () => Boolean(runtime?.supportsInlineMarkup),
        attachRuntime(nextRuntime: BergamotTranslationRuntime | null) {
            runtime = nextRuntime;
        },
        translate(input: BergamotTranslateInput): Promise<BergamotTranslateOutput> {
            const priority: LocalTranslationPriority = input.priority ?? 'batch';
            const format: LocalTranslationFormat = input.format ?? 'plain';
            return enqueue(priority, async () => {
                const startedAt = now();
                if (runtime) {
                    const effectiveFormat: LocalTranslationFormat = runtime.supportsInlineMarkup ? format : 'plain';
                    const text = await runtime.translate({
                        ...input,
                        format: effectiveFormat,
                        priority,
                    });
                    return {
                        text,
                        alignedMarkup: effectiveFormat === 'inline-markup',
                        engine: 'bergamot-wasm',
                        elapsedMs: Math.max(0, now() - startedAt),
                    };
                }
                if (options.fallback) {
                    const text = await options.fallback({...input, format: 'plain', priority});
                    return {
                        text,
                        alignedMarkup: false,
                        engine: 'fallback',
                        elapsedMs: Math.max(0, now() - startedAt),
                    };
                }
                throw new Error('BERGAMOT_RUNTIME_NOT_ATTACHED');
            });
        },
        async dispose(): Promise<void> {
            const current = runtime;
            runtime = null;
            await current?.dispose?.();
        },
    };
}
