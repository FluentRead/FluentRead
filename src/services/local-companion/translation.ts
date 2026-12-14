/**
 * @file src/services/local-companion/translation.ts
 * 文件职责：让设置试译与本地翻译服务共用混元原生推理路径。
 * 主要内容：仅匹配已配对伴侣明确声明的当前模型，复用浏览器分块、提示和输出检查。
 * 模块边界：不读取网页、不发送识别上下文；未匹配或运行失败时由原离屏端口处理整个请求。
 */
import {getLocalTranslationModel} from '@/src/core/config/localTranslation';
import {companionChatModel} from '@/src/core/config/localCompanion';
import {resolveLocalTranslationLanguageCode} from '@/src/core/language/localTranslation';
import {assertLocalTranslationOutput, hunyuanChatOptions, splitLocalTranslationText} from '@/src/core/translation/localInference';
import {LocalCompanionError} from '@/src/platform/local-companion/client';
import {
    localTranslationOffscreenAdapter,
    type LocalTranslationOffscreenOptions,
    type LocalTranslationRequest,
} from '@/src/platform/offscreen/localTranslation';
import {getLocalCompanion} from './runtime';

type ChatResult = {choices?: {finish_reason?: string; message?: {content?: unknown}}[]};

export async function translateLocal(
    request: LocalTranslationRequest,
    options: LocalTranslationOffscreenOptions = {},
): Promise<string> {
    const {model, text} = request;
    if (getLocalTranslationModel(model).engine !== 'hunyuan' || !text.trim() || request.format === 'inline-markup') {
        return localTranslationOffscreenAdapter.translate(request, options);
    }
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 120_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const source = resolveLocalTranslationLanguageCode(model, request.sourceLanguage, request.sourceLanguageDetectionText?.trim() || text);
    const target = resolveLocalTranslationLanguageCode(model, request.targetLanguage);
    if (source === target) return text;

    const {router, client} = getLocalCompanion();
    const outcome = await router.routeCompute({
        capability: 'llm',
        signal,
        accepts: descriptor => companionChatModel(descriptor) === model,
        async invokeCompanion(endpoint, baseUrl) {
            const cache = new Map<string, string>();
            let output = '';
            for (const chunk of splitLocalTranslationText(text)) {
                const trimmed = chunk.trim();
                if (!trimmed) {
                    output += chunk;
                    continue;
                }
                let translated = cache.get(trimmed);
                if (translated === undefined) {
                    const response = await client.invokeCapability<ChatResult>(baseUrl, endpoint, {
                        model, ...hunyuanChatOptions(trimmed, source, target), stream: false,
                    }, signal);
                    const choice = response?.choices?.[0];
                    const content = choice?.message?.content;
                    if (choice?.finish_reason !== 'stop' || typeof content !== 'string') {
                        throw new LocalCompanionError('invalid-response', '本地算力伴侣未返回完整译文');
                    }
                    assertLocalTranslationOutput(content, chunk);
                    translated = content.trim();
                    cache.set(trimmed, translated);
                }
                output += chunk.replace(trimmed, () => translated);
            }
            return output;
        },
        runBrowserFallback: () => localTranslationOffscreenAdapter.translate(request, {...options, signal}),
    });
    return outcome.result;
}
