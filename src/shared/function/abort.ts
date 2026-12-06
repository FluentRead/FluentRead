/**
 * @file src/shared/function/abort.ts
 * 文件职责：集中提供标准化的取消异常、超时异常创建及 AbortError 判定工具，统一各请求与语音合成链路的取消语义。
 * 主要内容：提供 `createAbortError`、`isAbortError`、`createTimeoutError` 与 `throwIfAborted`，保持标准 Error.name 命名并支持自定义中文提示文案。
 * 模块边界：位于 src/shared 无状态基础层，只构造和检查标准 Error 与 AbortSignal，不管理定时器、取消控制器或网络请求。
 */

/** 构造 name 为 AbortError 的标准取消异常。 */
export function createAbortError(message = 'Operation aborted'): Error {
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
}

/** 判断未知异常是否为标准 AbortError。 */
export function isAbortError(error: unknown): error is Error & {readonly name: 'AbortError'} {
    return error instanceof Error && error.name === 'AbortError';
}

/** 构造 name 为 TimeoutError 的标准超时异常。 */
export function createTimeoutError(message: string): Error {
    const error = new Error(message);
    error.name = 'TimeoutError';
    return error;
}

/** 若传入的 AbortSignal 已处于取消状态，立即抛出标准 AbortError。 */
export function throwIfAborted(signal: AbortSignal | undefined, message?: string): void {
    if (signal?.aborted) throw createAbortError(message);
}
