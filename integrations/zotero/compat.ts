/**
 * @file integrations/zotero/compat.ts
 * 文件职责：为 Zotero 7（Firefox 115 ESR）提供运行时兼容补丁、跨 Realm 安全错误判定与轻量化中英文文案工具。
 * 主要内容：幂等补齐 Promise.withResolvers 与 AbortSignal.any；不依赖易跨沙箱失效的 instanceof 检查 AbortError、TimeoutError 与错误消息；按 Zotero.locale 解析界面语言并在未指定时默认中文。
 * 模块边界：无外部依赖与 Zotero 全局访问，供引擎、翻译、队列和工作台共同复用。
 */

export type ZoteroUiLocale = 'zh' | 'en';

type PromiseWithResolversResult<T> = {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
};

type PromiseConstructorLike = PromiseConstructor & {
    withResolvers?: <T>() => PromiseWithResolversResult<T>;
};

type AbortSignalConstructorLike = typeof AbortSignal & {
    any?: (signals: Iterable<AbortSignal>) => AbortSignal;
};

/** 为 Zotero 7（Firefox 115 ESR）幂等补齐 PDF.js 与现代异步流程依赖的标准 API。 */
export function installZoteroRuntimeCompat(target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>): void {
    const PromiseCtor = target.Promise as PromiseConstructorLike | undefined;
    if (PromiseCtor && typeof PromiseCtor.withResolvers !== 'function') {
        Object.defineProperty(PromiseCtor, 'withResolvers', {
            value: function withResolvers<T>(this: PromiseConstructor): PromiseWithResolversResult<T> {
                let resolve!: (value: T | PromiseLike<T>) => void;
                let reject!: (reason?: unknown) => void;
                const promise = new this<T>((res, rej) => {
                    resolve = res;
                    reject = rej;
                });
                return {promise, resolve, reject};
            },
            configurable: true,
            writable: true,
        });
    }

    const AbortSignalCtor = target.AbortSignal as AbortSignalConstructorLike | undefined;
    const AbortControllerCtor = target.AbortController as typeof AbortController | undefined;
    if (AbortSignalCtor && AbortControllerCtor && typeof AbortSignalCtor.any !== 'function') {
        Object.defineProperty(AbortSignalCtor, 'any', {
            value: function any(signals: Iterable<AbortSignal>): AbortSignal {
                const controller = new AbortControllerCtor();
                const list = Array.from(signals);
                for (const signal of list) {
                    if (signal?.aborted) {
                        controller.abort(signal.reason);
                        return controller.signal;
                    }
                }
                const cleanups: Array<() => void> = [];
                const detach = () => {
                    for (const cleanup of cleanups) cleanup();
                    cleanups.length = 0;
                };
                for (const signal of list) {
                    if (!signal || typeof signal.addEventListener !== 'function') continue;
                    const onAbort = () => {
                        detach();
                        if (!controller.signal.aborted) controller.abort(signal.reason);
                    };
                    signal.addEventListener('abort', onAbort, {once: true});
                    cleanups.push(() => signal.removeEventListener('abort', onAbort));
                }
                return controller.signal;
            },
            configurable: true,
            writable: true,
        });
    }
}

export function getErrorName(error: unknown): string {
    if (error != null && typeof error === 'object') {
        const name = (error as {name?: unknown}).name;
        if (typeof name === 'string') return name;
    }
    return '';
}

/** 跨 Gecko 沙箱 / ChromeWindow Realm 安全识别取消错误。 */
export function isAbortError(error: unknown): boolean {
    return getErrorName(error) === 'AbortError';
}

/** 跨 Gecko 沙箱 / ChromeWindow Realm 安全识别超时错误。 */
export function isTimeoutError(error: unknown): boolean {
    return getErrorName(error) === 'TimeoutError';
}

/** 跨 Realm 安全提取非空错误消息，缺失时回落到调用方提示。 */
export function getErrorMessage(error: unknown, fallback: string): string {
    if (error != null && typeof error === 'object') {
        const message = (error as {message?: unknown}).message;
        if (typeof message === 'string' && message.trim().length > 0) return message;
    }
    return fallback;
}

/** 未提供语言或 zh* 均使用中文，其余语言使用英文界面。 */
export function resolveZoteroLocale(locale?: string): ZoteroUiLocale {
    if (typeof locale !== 'string' || !locale.trim()) return 'zh';
    return /^zh(?:[-_]|$)/iu.test(locale.trim()) ? 'zh' : 'en';
}

export function zoteroText(locale: ZoteroUiLocale, zh: string, en: string): string {
    return locale === 'en' ? en : zh;
}
