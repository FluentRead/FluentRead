/**
 * @file src/services/llm/errors.ts
 * 文件职责：按结构特征识别 HTTP 失败与重试包装异常，并转交共享 transport 错误归一层，供翻译 provider 与 Harness 共用。
 * 主要内容：在不引入 AI SDK 运行时的前提下解包 RetryError 风格异常的 lastError，识别 LlmHttpFailure 与 AI_APICallError，并原位重新导出同一 LlmTransportError 类。
 * 模块边界：位于 src/services/llm 共享协议层，零 config/store 依赖；不发送网络请求、不依赖第三方 SDK 运行时。
 */
import {normalizeLlmTransportError, type LlmHttpFailure, type LlmTransportError} from './transportErrors';
export {LlmTransportError} from './transportErrors';

function isHttpFailure(value: unknown): value is LlmHttpFailure {
    return value instanceof Error
        && typeof (value as Partial<LlmHttpFailure>).isRetryable === 'boolean'
        && (value.name === 'LlmHttpFailure' || value.name === 'AI_APICallError');
}

export function normalizeAiSdkError(
    service: string,
    error: unknown,
    apiKey?: string | readonly string[],
    callerAborted = false,
): LlmTransportError {
    const candidate = error instanceof Error && error.name === 'AI_RetryError' && 'lastError' in error
        ? (error as Error & {lastError: unknown}).lastError
        : error;
    return normalizeLlmTransportError(
        service,
        candidate,
        apiKey,
        callerAborted,
        isHttpFailure(candidate) ? candidate : undefined,
    );
}
