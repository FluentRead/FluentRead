/**
 * @file src/shared/onnx/workerHelpers.ts
 * 文件职责：为本地翻译、本地 TTS 与本地视频转写三个 Offscreen/Worker 链提供共享的扩展资源地址解析与 Worker 生命周期错误封装。
 * 主要内容：导出 `resolveExtensionAssetUrl`、`createWorkerLifecycleError`、`isWorkerLifecycleError`、`toWorkerError` 与 `createWorkerAbortError`，消除三套离屏推理链之间重复的底层样板与漂移风险。
 * 模块边界：仅封装无业务状态的小型工具，不持有 Worker 实例、不调度队列，也不访问扩展存储或 DOM。
 */

export type WorkerLifecycleError = Error & {retryableWorkerFailure?: true};

/** 解析扩展内置 Worker 脚本或 ONNX 资源地址，优先使用 browser.runtime，兼容 chrome.runtime，否则回退当前全局 location。 */
export function resolveExtensionAssetUrl(
    path: string,
    baseHref: string | (() => string) = () => globalThis.location.href,
): string {
    const globals = globalThis as typeof globalThis & {
        browser?: {runtime?: {getURL?: (value: string) => string}};
        chrome?: {runtime?: {getURL?: (value: string) => string}};
    };
    const browserRuntime = globals.browser?.runtime;
    const chromeRuntime = globals.chrome?.runtime;
    const resolved = typeof browserRuntime?.getURL === 'function'
        ? browserRuntime.getURL(path)
        : typeof chromeRuntime?.getURL === 'function'
            ? chromeRuntime.getURL(path)
            : '';
    return resolved || new URL(path, typeof baseHref === 'function' ? baseHref() : baseHref).toString();
}

export function createWorkerLifecycleError(message: string): WorkerLifecycleError {
    const error = new Error(message) as WorkerLifecycleError;
    error.retryableWorkerFailure = true;
    return error;
}

export function isWorkerLifecycleError(error: unknown): error is WorkerLifecycleError {
    return error instanceof Error && (error as WorkerLifecycleError).retryableWorkerFailure === true;
}

export function toWorkerError(value: unknown, fallback: string): Error {
    return value instanceof Error ? value : new Error(typeof value === 'string' ? value : fallback);
}

export function createWorkerAbortError(message: string): Error {
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
}
