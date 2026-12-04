/**
 * @file integrations/zotero/translation.ts
 * 文件职责：把 Zotero 独立设置连接到 FluentRead 的 24 项翻译服务（智能免费加速池、主流大模型预设、Claude/Gemini 原生协议、DeepL/DeepLX、Ollama 与自定义 OpenAI 兼容接口）及学术翻译优化。
 * 主要内容：每次调用固定设置，术语在本地用已有占位符规则保护与恢复；智能免费池复用 createFreeFallbackRunner 内存态健康调度与多路公共适配器（不引入浏览器扩展存储或 DNR 规则）；AI 服务支持学术/忠实/流畅系统提示词、篇章术语上下文、thinkingEffort、响应规范化与未闭合思考标签拦截；全服务统一有界读取、取消超时与密钥脱敏。
 * 模块边界：不读取 Zotero、浏览器扩展配置或持久化；网络端口支持测试注入，不暴露原始凭据。
 */
import {services} from '../../src/core/config/catalog';
import {protectGlossaryText, type GlossaryProtectionEntry} from '../../src/core/glossary';
import {normalizeChineseLanguageCode} from '../../src/core/language/chinese';
import {isNativeBatchResponseError} from '../../src/core/translation/nativeBatch';
import {stripTranslationReasoning} from '../../src/core/translation/prompts';
import {isClearlyWrongLanguageResponse, isLikelyUntranslatedResponse} from '../../src/core/translation/resultValidation';
import {parseTranslationSlots, serializeTranslationSlots} from '../../src/core/translation/slotProtocol';
import {createRuntimeAbortContext, setRuntimeFetch, type RuntimeFetch} from '../../src/platform/http/runtime';
import {parseChatCompletionsEndpoint} from '../../src/providers/translation/ai-sdk/endpoints';
import {standaloneOpenAIExecution} from '../../src/providers/translation/ai-sdk/openai-http';
import {LlmTransportError, normalizeLlmTransportError} from '../../src/providers/translation/ai-sdk/transport-errors';
import {translateBilibiliFree} from '../../src/providers/translation/bilibili-free';
import claudeProvider from '../../src/providers/translation/claude';
import deeplProvider from '../../src/providers/translation/deepl';
import {
    translateExtendedFreeWebText,
    translateIflyrecBatch,
    translateVivaldiBatch,
} from '../../src/providers/translation/free-extended-web';
import {translateOfficialFreeWebText} from '../../src/providers/translation/free-official-web';
import {translatePublicFreeWebText} from '../../src/providers/translation/free-public-web';
import {translateFreeWebText} from '../../src/providers/translation/free-web';
import geminiProvider from '../../src/providers/translation/gemini';
import {translateGoogleOwnerTexts, translateGoogleText} from '../../src/providers/translation/google';
import {translateMicrosoftTextsWithTransport} from '../../src/providers/translation/microsoftTransport';
import {translateMyMemoryText} from '../../src/providers/translation/mymemory';
import {
    createFreeFallbackRunner,
    UntranslatedFreeResultError,
    WrongLanguageFreeResultError,
    type FreeFallbackCandidate,
} from '../../src/services/translation/freeFallback';
import {
    attachTranslationProviderConfig,
    createTranslationProviderConfigSnapshot,
} from '../../src/services/translation/requestSnapshot';
import {commonMsgTemplate} from '../../src/services/translation/templates';
import {
    createDocumentSegmentTranslator,
    type DocumentTranslationRequestOptions,
} from '../../src/features/document-translation/services/translation';
import {isTimeoutError} from './compat';
import type {TranslationSettings, TranslationStyle} from './contracts';
import {
    getZoteroServiceDefinition,
    resolveEffectiveEndpoint,
    resolveEffectiveModel,
    serviceIsAi,
    type ZoteroServiceId,
} from './serviceCatalog';
import {normalizeCompatibleEndpoint, normalizeServiceEndpoint, normalizeSettings} from './settings';

export interface ZoteroTranslationOptions {fetch?: RuntimeFetch; timeoutMs?: number}

const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_SUCCESS_BODY_BYTES = 16 * 1024 * 1024;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

// Zotero 进程内共享的免费池健康调度器（纯内存，不依赖浏览器扩展 storage 或 DNR）。
const zoteroFreePoolRunner = createFreeFallbackRunner(4);

// Scoped runtimeFetch override stack so tests injecting options.fetch intercept shared provider adapters cleanly.
const runtimeFetchStack: RuntimeFetch[] = [];

async function withScopedRuntimeFetch<T>(scoped: RuntimeFetch | undefined, run: () => Promise<T>): Promise<T> {
    if (!scoped) return await run();
    runtimeFetchStack.push(scoped);
    setRuntimeFetch(scoped);
    try {
        return await run();
    } finally {
        const idx = runtimeFetchStack.lastIndexOf(scoped);
        if (idx >= 0) runtimeFetchStack.splice(idx, 1);
        setRuntimeFetch(runtimeFetchStack[runtimeFetchStack.length - 1]);
    }
}

export function buildStyleSystemPrompt(style: TranslationStyle = 'academic', customPrompt?: string): string {
    const base = style === 'faithful'
        ? 'You are a precise technical and academic translator. Translate faithfully sentence-by-sentence, closely preserving original structure, terminology, numbers, citations (such as [1, 2] or (Author, 2024)), formulas, and formatting. Output ONLY the translation with no commentary or explanations.'
        : style === 'fluent'
            ? 'You are a fluent professional translator. Translate into smooth, idiomatic, easy-to-read prose in the target language while accurately preserving all technical terms, citations, formulas, and factual meaning. Output ONLY the translation with no commentary or explanations.'
            : 'You are an expert academic paper translator. Translate accurately into concise, natural scholarly prose in the target language. Preserve all mathematical formulas, LaTeX notation, variables, citations (such as [1, 2] or (Author, 2024)), figure/table references (Figure N, Table N), code identifiers, URLs, and technical acronyms accurately. Output ONLY the translation with no commentary or explanations.';
    const extra = typeof customPrompt === 'string'
        ? customPrompt.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '').trim().slice(0, 1000)
        : '';
    return extra ? `${base}\n\nAdditional user instructions:\n${extra}` : base;
}

function buildSyntheticResponse(response: Response, body: BodyInit | null): Response {
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    return new Response(NULL_BODY_STATUSES.has(response.status) ? null : body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}

function isShortAllCapsAcronym(term: string): boolean {
    return /^[A-Z0-9][A-Z0-9_-]{1,7}$/u.test(term) && /[A-Z]{2}/u.test(term);
}

export function parseZoteroGlossary(value: string): GlossaryProtectionEntry[] {
    const entries: GlossaryProtectionEntry[] = [];
    for (const line of value.split(/\r?\n/u)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const match = trimmed.match(/^([^=\t]+?)(?:\t|\s*=\s*)(.*)$/u);
        const source = match?.[1].trim() ?? '';
        if (!match || !source) throw new Error('术语表请每行填写“原词 = 译法”（留空译法可保留原词不译）');
        const target = match[2].trim();
        entries.push({source, target, caseSensitive: isShortAllCapsAcronym(source)});
        if (entries.length > 500) throw new Error('术语表最多支持 500 个词条');
    }
    return entries;
}

function isRedirectFetchError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const message = typeof (error as {message?: unknown}).message === 'string' ? (error as {message: string}).message : '';
    const cause = (error as {cause?: {message?: unknown}}).cause;
    const causeMessage = cause && typeof cause.message === 'string' ? cause.message : '';
    return /redirect/iu.test(`${message} ${causeMessage}`);
}

/** 按字节上限读取响应体，防止异常或恶意端点返回超大错误页耗尽内存。 */
async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
    if (!response.body) {
        const text = await response.text();
        const encoded = new TextEncoder().encode(text);
        const bounded = encoded.byteLength > maxBytes ? encoded.subarray(0, maxBytes) : encoded;
        const copy = new Uint8Array(new ArrayBuffer(bounded.byteLength));
        copy.set(bounded);
        return copy;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (total < maxBytes) {
            const {done, value} = await reader.read();
            if (done) break;
            if (!value?.byteLength) continue;
            const remaining = maxBytes - total;
            if (value.byteLength > remaining) {
                chunks.push(value.subarray(0, remaining));
                total += remaining;
                break;
            }
            chunks.push(value);
            total += value.byteLength;
        }
    } finally {
        try {await reader.cancel();} catch { /* 取消流失败不覆盖已读取内容。 */ }
        finally {reader.releaseLock();}
    }
    const output = new Uint8Array(new ArrayBuffer(total));
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return output;
}

function coerceFiniteNumber(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
        const parsed = Number(value.trim());
        if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
}

function normalizeUsageFields(value: unknown): Record<string, unknown> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const source = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
        const num = coerceFiniteNumber(source[key]);
        if (num !== undefined) normalized[key] = num;
    }
    const normalizeDetails = (raw: unknown, keys: readonly string[]) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
        const details: Record<string, unknown> = {};
        for (const key of keys) {
            const num = coerceFiniteNumber((raw as Record<string, unknown>)[key]);
            if (num !== undefined) details[key] = num;
        }
        return Object.keys(details).length ? details : undefined;
    };
    const promptDetails = normalizeDetails(source.prompt_tokens_details, ['cached_tokens']);
    if (promptDetails) normalized.prompt_tokens_details = promptDetails;
    const completionDetails = normalizeDetails(source.completion_tokens_details,
        ['reasoning_tokens', 'accepted_prediction_tokens', 'rejected_prediction_tokens']);
    if (completionDetails) normalized.completion_tokens_details = completionDetails;
    return normalized;
}

/**
 * 兼容常见 OpenAI 网关的轻微类型偏差（数值 id、字符串时间戳/usage、对象型 reasoning），
 * 同时显式拦截模型拒绝（refusal）、内容审核（content_filter）与截断（length）。
 */
function normalizeCompatiblePayload(parsed: unknown): unknown {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return parsed;
    const root = {...(parsed as Record<string, unknown>)};
    if (typeof root.id === 'number') root.id = String(root.id);
    else if (root.id != null && typeof root.id !== 'string') delete root.id;
    if (root.model != null && typeof root.model !== 'string') root.model = String(root.model);
    if (root.created != null) {
        const created = coerceFiniteNumber(root.created);
        if (created !== undefined) root.created = created;
        else delete root.created;
    }
    if (root.usage != null) {
        const usage = normalizeUsageFields(root.usage);
        if (usage) root.usage = usage;
        else delete root.usage;
    }
    if (Array.isArray(root.choices)) {
        root.choices = root.choices.map(rawChoice => {
            if (!rawChoice || typeof rawChoice !== 'object' || Array.isArray(rawChoice)) return rawChoice;
            const choice = {...(rawChoice as Record<string, unknown>)};
            const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason.trim().toLowerCase() : '';
            if (finishReason === 'content_filter') {
                throw new LlmTransportError('翻译内容触发了模型安全过滤（content_filter），请调整服务或分段后重试', {
                    kind: 'response', retryable: false, code: 'CONTENT_FILTER',
                });
            }
            if (finishReason === 'length') {
                throw new LlmTransportError('模型输出因长度限制被截断，请重试或改用更大输出上限的模型', {
                    kind: 'response', retryable: true, code: 'OUTPUT_TRUNCATED',
                });
            }
            if (choice.finish_reason != null && typeof choice.finish_reason !== 'string') {
                choice.finish_reason = String(choice.finish_reason);
            }
            if (choice.message && typeof choice.message === 'object' && !Array.isArray(choice.message)) {
                const message = {...(choice.message as Record<string, unknown>)};
                if (typeof message.refusal === 'string' && message.refusal.trim()) {
                    throw new LlmTransportError('模型拒绝了该段翻译请求，请检查模型策略或切换服务', {
                        kind: 'response', retryable: false, code: 'MODEL_REFUSAL',
                    });
                }
                if (message.reasoning != null && typeof message.reasoning !== 'string') delete message.reasoning;
                if (message.reasoning_content != null && typeof message.reasoning_content !== 'string') delete message.reasoning_content;
                choice.message = message;
            }
            return choice;
        });
    }
    return root;
}

/** 清理完整与未闭合的 <think> 推理块，避免推理文本泄漏进译文 PDF。 */
function stripAllReasoning(text: string): string {
    return stripTranslationReasoning(text).replace(/<think\b[^>]*>[\s\S]*$/iu, '').trim();
}

/** 即使适配网络忽略取消，也立即结束当前调用并观察晚到拒绝。 */
async function withRequestBudget<T>(work: (signal: AbortSignal) => Promise<T>, caller: AbortSignal | undefined,
    timeoutMs: number): Promise<T> {
    const budget = createRuntimeAbortContext(timeoutMs, caller);
    const signal = budget.signal;
    let abort: (() => void) | undefined;
    try {
        signal.throwIfAborted();
        return await new Promise<T>((resolve, reject) => {
            abort = () => reject(new DOMException(budget.didTimeout() ? '翻译请求超时，请重试或更换服务' : '翻译已取消',
                budget.didTimeout() ? 'TimeoutError' : 'AbortError'));
            signal.addEventListener('abort', abort, {once: true});
            Promise.resolve().then(() => {signal.throwIfAborted(); return work(signal);}).then(resolve, reject);
            if (signal.aborted) abort();
        });
    } finally {
        if (abort) signal.removeEventListener('abort', abort);
        budget.cleanup();
    }
}

function normalizeDeeplxLanguage(code: string): string {
    const normalized = normalizeChineseLanguageCode(code).toLowerCase();
    if (normalized === 'auto') return 'AUTO';
    if (normalized === 'zh-hans' || normalized === 'zh-cn') return 'ZH';
    if (normalized === 'zh-tw' || normalized === 'zh-hant') return 'ZH-HANT';
    if (normalized === 'fil') return 'TL';
    return normalized.toUpperCase();
}

function validateFreeTextOutput(origin: string, result: unknown, targetLanguage: string): string {
    if (typeof result !== 'string' || !result.trim()) throw new Error('免费翻译服务没有返回有效译文');
    if (isLikelyUntranslatedResponse(origin, result, targetLanguage)) throw new UntranslatedFreeResultError();
    if (isClearlyWrongLanguageResponse(origin, result, targetLanguage)) throw new WrongLanguageFreeResultError();
    return result;
}

function buildProviderSnapshot(
    serviceKey: string,
    settings: TranslationSettings,
    sourceLanguage: string,
    targetLanguage: string,
    model: string,
    proxyUrl: string,
    glossaryProtectedTokens?: readonly string[],
) {
    const thinkingEffort = settings.thinkingEffort ?? 'auto';
    return createTranslationProviderConfigSnapshot({
        service: serviceKey,
        from: sourceLanguage,
        to: targetLanguage,
        useCache: false,
        enableAIContext: false,
        model: {[serviceKey]: model},
        customModel: {},
        proxy: proxyUrl ? {[serviceKey]: proxyUrl} : {},
        custom: serviceKey === services.custom ? proxyUrl : '',
        deeplx: '',
        deeplApiPlan: settings.apiKey.trim().endsWith(':fx') ? 'free' : 'pro',
        newApiUrl: '',
        minimaxBillingPlan: '',
        minimaxRegion: '',
        mimoBillingPlan: '',
        mimoRegion: '',
        azureOpenaiEndpoint: '',
        customBody: {},
        system_role: {},
        user_role: {},
        deepseekApiType: '',
        deepseekThinkingMode: '',
        token: settings.apiKey ? {[serviceKey]: settings.apiKey} : {},
        ...(thinkingEffort !== 'auto' && model ? {modelThinking: {[serviceKey]: {[model]: thinkingEffort}}} : {}),
        ...(glossaryProtectedTokens ? {glossaryProtectedTokens} : {}),
    });
}

export function createZoteroTranslator(rawSettings: TranslationSettings, options: ZoteroTranslationOptions = {}) {
    const settings = normalizeSettings(rawSettings);
    const serviceDef = getZoteroServiceDefinition(settings.service);
    const glossary = parseZoteroGlossary(settings.glossary);
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs! > 0
        ? options.timeoutMs!
        : serviceDef.defaultTimeoutMs;
    const rawFetch = options.fetch ?? globalThis.fetch;

    const sendCredentialSafeFetch: RuntimeFetch = async (input, init) => {
        try {
            return await rawFetch(input, {
                ...init, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
            });
        } catch (error) {
            if (!init?.signal?.aborted && isRedirectFetchError(error)) {
                throw new LlmTransportError('接口返回了重定向响应；为保护 API 密钥安全已禁用自动重定向，请填写最终直连地址', {
                    kind: 'bad-request', retryable: false, code: 'REDIRECT_NOT_ALLOWED',
                });
            }
            throw error;
        }
    };

    const sendPublicFreeFetch: RuntimeFetch = async (input, init) =>
        await rawFetch(input, {
            ...init, credentials: 'omit', referrerPolicy: 'no-referrer',
        });

    const runWithGlossaryBatch = async (
        sources: string[],
        activeSignal: AbortSignal,
        runner: (texts: string[], enableBatch: boolean) => Promise<string[]>,
        enableBatch: boolean,
    ): Promise<string[]> => {
        const packets = sources.map((source, index) => protectGlossaryText(source, glossary, String(index)));
        const execute = async (batchPackets: typeof packets, allowBatch: boolean) => {
            const results = await runner(batchPackets.map(p => p.text), allowBatch);
            activeSignal.throwIfAborted();
            if (!Array.isArray(results) || results.length !== batchPackets.length) {
                throw new Error('批量翻译返回数量与请求不一致');
            }
            return results.map((result, index) => batchPackets[index].restore(result));
        };
        try {
            return await execute(packets, enableBatch);
        } catch (error) {
            if (packets.length > 1 && isNativeBatchResponseError(error)) {
                const fallbackResults: string[] = [];
                for (const packet of packets) {
                    activeSignal.throwIfAborted();
                    const [single] = await execute([packet], false);
                    fallbackResults.push(single);
                }
                return fallbackResults;
            }
            throw error;
        }
    };

    const runSingleProtectedEach = async (
        sources: string[],
        activeSignal: AbortSignal,
        translateOne: (text: string, protectedTokens?: readonly string[]) => Promise<string>,
    ): Promise<string[]> => {
        const results: string[] = [];
        for (let index = 0; index < sources.length; index++) {
            activeSignal.throwIfAborted();
            const packet = protectGlossaryText(sources[index], glossary, String(index));
            const raw = await translateOne(packet.text, packet.tokens);
            activeSignal.throwIfAborted();
            results.push(packet.restore(raw));
        }
        return results;
    };

    const translateViaFreePool = async (
        sources: string[],
        sourceLanguage: string,
        targetLanguage: string,
        activeSignal: AbortSignal,
        enableNativeBatch: boolean,
    ): Promise<string[]> => {
        const packets = sources.map((source, index) => protectGlossaryText(source, glossary, String(index)));
        const texts = packets.map(p => p.text);
        const deadline = Date.now() + timeoutMs;

        const validateBatch = (results: unknown): string[] => {
            if (!Array.isArray(results) || results.length !== packets.length) {
                throw new Error('免费池批量翻译返回条数异常');
            }
            return results.map((item, index) => {
                const validated = validateFreeTextOutput(packets[index].text, item, targetLanguage);
                return packets[index].restore(validated);
            });
        };

        // Multi-segment batch: try native-batch free engines first for speed, falling back to single-text pool if all batch routes fail.
        if (packets.length > 1 && enableNativeBatch) {
            const batchSlot = serializeTranslationSlots(texts);
            const nonce = batchSlot.starts[0]!.slice('___FLUENTREAD_'.length, -'_0_BEGIN___'.length);
            const packBatch = (results: unknown): string => {
                const validated = validateBatch(results);
                const packed = serializeTranslationSlots(validated, nonce).payload;
                if (!parseTranslationSlots(batchSlot, packed)) throw new Error('免费池批量槽位校验失败');
                return packed;
            };
            const batchCandidates: FreeFallbackCandidate[] = [
                {
                    identity: 'zotero:free:batch:microsoft',
                    label: 'Microsoft',
                    weight: 3.2,
                    translate: async (sig) => packBatch(
                        await translateMicrosoftTextsWithTransport(sendCredentialSafeFetch, texts, sourceLanguage, targetLanguage, sig, true),
                    ),
                },
                {
                    identity: 'zotero:free:batch:google',
                    label: 'Google',
                    weight: 2.6,
                    translate: async (sig, lease) => packBatch(
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translateGoogleOwnerTexts(texts, sourceLanguage, targetLanguage, sig, lease, 12_000)),
                    ),
                },
                {
                    identity: 'zotero:free:batch:iflyrec',
                    label: 'iFlyrec',
                    weight: 2.2,
                    translate: async (sig) => packBatch(
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translateIflyrecBatch(texts, sourceLanguage, targetLanguage, sig)),
                    ),
                },
                {
                    identity: 'zotero:free:batch:vivaldi',
                    label: 'Vivaldi',
                    weight: 1.8,
                    translate: async (sig) => packBatch(
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translateVivaldiBatch(texts, sourceLanguage, targetLanguage, sig)),
                    ),
                },
            ];
            try {
                const packedOut = await zoteroFreePoolRunner(batchCandidates, {
                    signal: activeSignal,
                    timeoutMs: Math.min(15_000, timeoutMs),
                    cooldownMs: 30_000,
                    deadline,
                });
                const unpacked = parseTranslationSlots(batchSlot, packedOut);
                if (unpacked) return unpacked;
            } catch {
                activeSignal.throwIfAborted();
                // Fall through to full 16-provider single-segment failover pool.
            }
        }

        const outputs: string[] = [];
        for (const packet of packets) {
            activeSignal.throwIfAborted();
            const origin = packet.text;
            const snapshot = buildProviderSnapshot(services.freeTranslation, settings, sourceLanguage, targetLanguage, '', '', packet.tokens);
            const makeReq = () => attachTranslationProviderConfig({
                origin,
                sourceLanguage,
                targetLanguage,
                abortSignal: activeSignal,
            }, snapshot);
            const singleCandidates: FreeFallbackCandidate[] = [
                {
                    identity: 'zotero:free:microsoft',
                    label: 'Microsoft',
                    weight: 3.2,
                    translate: async sig => {
                        const [out] = await translateMicrosoftTextsWithTransport(sendCredentialSafeFetch, [origin], sourceLanguage, targetLanguage, sig, false);
                        return validateFreeTextOutput(origin, out, targetLanguage);
                    },
                },
                {
                    identity: 'zotero:free:bilibili',
                    label: 'Bilibili',
                    weight: 2.8,
                    translate: async sig => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translateBilibiliFree({...makeReq(), abortSignal: sig})),
                        targetLanguage,
                    ),
                },
                {
                    identity: 'zotero:free:google',
                    label: 'Google',
                    weight: 2.6,
                    translate: async (sig, lease) => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translateGoogleText(origin, sourceLanguage, targetLanguage, sig, false, 10_000, lease)),
                        targetLanguage,
                    ),
                },
                {
                    identity: 'zotero:free:iflyrec',
                    label: 'iFlyrec',
                    weight: 2.2,
                    translate: async sig => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translateExtendedFreeWebText('iflyrecFree', origin, sourceLanguage, targetLanguage, sig)),
                        targetLanguage,
                    ),
                },
                {
                    identity: 'zotero:free:volcengine',
                    label: 'Volcengine',
                    weight: 1.9,
                    translate: async sig => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translateFreeWebText('volcengineFree', origin, sourceLanguage, targetLanguage, sig)),
                        targetLanguage,
                    ),
                },
                {
                    identity: 'zotero:free:alibaba',
                    label: 'Alibaba',
                    weight: 1.9,
                    translate: async sig => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translateOfficialFreeWebText('alibabaFree', origin, sourceLanguage, targetLanguage, sig)),
                        targetLanguage,
                    ),
                },
                {
                    identity: 'zotero:free:vivaldi',
                    label: 'Vivaldi',
                    weight: 1.8,
                    translate: async sig => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translateExtendedFreeWebText('vivaldiFree', origin, sourceLanguage, targetLanguage, sig)),
                        targetLanguage,
                    ),
                },
                {
                    identity: 'zotero:free:lara',
                    label: 'Lara',
                    weight: 1.6,
                    translate: async sig => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translateOfficialFreeWebText('laraFree', origin, sourceLanguage, targetLanguage, sig)),
                        targetLanguage,
                    ),
                },
                {
                    identity: 'zotero:free:itranslate',
                    label: 'iTranslate',
                    weight: 1.3,
                    translate: async sig => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translatePublicFreeWebText('itranslateFree', origin, sourceLanguage, targetLanguage, sig)),
                        targetLanguage,
                    ),
                },
                {
                    identity: 'zotero:free:so360',
                    label: '360',
                    weight: 1.2,
                    translate: async sig => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translatePublicFreeWebText('so360Free', origin, sourceLanguage, targetLanguage, sig)),
                        targetLanguage,
                    ),
                },
                {
                    identity: 'zotero:free:pons',
                    label: 'PONS',
                    weight: 1.0,
                    translate: async sig => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translatePublicFreeWebText('ponsFree', origin, sourceLanguage, targetLanguage, sig)),
                        targetLanguage,
                    ),
                },
                {
                    identity: 'zotero:free:mint',
                    label: 'Wikimedia MinT',
                    weight: 1.0,
                    translate: async sig => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translatePublicFreeWebText('wikimediaMintFree', origin, sourceLanguage, targetLanguage, sig)),
                        targetLanguage,
                    ),
                },
                {
                    identity: 'zotero:free:glosbe',
                    label: 'Glosbe',
                    weight: 0.9,
                    translate: async sig => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translateExtendedFreeWebText('glosbeFree', origin, sourceLanguage, targetLanguage, sig)),
                        targetLanguage,
                    ),
                },
                {
                    identity: 'zotero:free:yandex',
                    label: 'Yandex',
                    weight: 0.9,
                    translate: async sig => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translateFreeWebText('yandexFree', origin, sourceLanguage, targetLanguage, sig)),
                        targetLanguage,
                    ),
                },
                {
                    identity: 'zotero:free:ddg',
                    label: 'DuckDuckGo',
                    weight: 0.9,
                    translate: async sig => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translateExtendedFreeWebText('duckDuckGoFree', origin, sourceLanguage, targetLanguage, sig)),
                        targetLanguage,
                    ),
                },
                {
                    identity: 'zotero:free:mymemory',
                    label: 'MyMemory',
                    weight: 0.7,
                    translate: async sig => validateFreeTextOutput(
                        origin,
                        await withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                            translateMyMemoryText(origin, {sourceLanguage, targetLanguage, abortSignal: sig})),
                        targetLanguage,
                    ),
                },
            ];
            const settled = await zoteroFreePoolRunner(singleCandidates, {
                signal: activeSignal,
                timeoutMs: Math.min(12_000, timeoutMs),
                cooldownMs: 30_000,
                deadline,
            });
            outputs.push(packet.restore(settled));
        }
        return outputs;
    };

    const translateViaDeeplx = async (
        sources: string[],
        sourceLanguage: string,
        targetLanguage: string,
        activeSignal: AbortSignal,
    ): Promise<string[]> => {
        const endpoint = normalizeServiceEndpoint('deeplx', resolveEffectiveEndpoint('deeplx', settings.endpoint));
        if (!endpoint) throw new Error('请填写有效的 DeepLX 接口地址');
        const sourceLang = normalizeDeeplxLanguage(sourceLanguage);
        const targetLang = normalizeDeeplxLanguage(targetLanguage);
        return await runSingleProtectedEach(sources, activeSignal, async text => {
            const headers: Record<string, string> = {'Content-Type': 'application/json'};
            if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`;
            const resp = await sendCredentialSafeFetch(endpoint, {
                method: 'POST',
                headers,
                body: JSON.stringify({text, source_lang: sourceLang, target_lang: targetLang}),
                signal: activeSignal,
            });
            if (!resp.ok) {
                await readBoundedBytes(resp, MAX_ERROR_BODY_BYTES).catch(() => undefined);
                throw Object.assign(new Error(`DeepLX 请求失败（HTTP ${resp.status}）`), {statusCode: resp.status});
            }
            const rawBytes = await readBoundedBytes(resp, MAX_SUCCESS_BODY_BYTES);
            const parsed = JSON.parse(new TextDecoder().decode(rawBytes)) as {data?: unknown; code?: unknown; message?: unknown};
            const translated = typeof parsed?.data === 'string' ? parsed.data.trim() : '';
            if (!translated) {
                throw new Error(typeof parsed?.message === 'string' && parsed.message ? parsed.message : 'DeepLX 未返回有效译文');
            }
            return translated;
        });
    };

    const translateViaNativeAi = async (
        protocol: 'claude' | 'gemini',
        sources: string[],
        sourceLanguage: string,
        targetLanguage: string,
        request: DocumentTranslationRequestOptions,
        activeSignal: AbortSignal,
    ): Promise<string[]> => {
        const effectiveModel = resolveEffectiveModel(settings.service, settings.model);
        if (!effectiveModel || /[\u0000-\u001f]/u.test(effectiveModel)) {
            throw new Error('请在设置中填写有效的模型名称');
        }
        const customProxy = settings.endpoint
            ? normalizeServiceEndpoint(settings.service, settings.endpoint)
            : '';
        if (!settings.apiKey && !customProxy) {
            throw new Error(protocol === 'claude' ? '请在设置中填写 Claude API Key' : '请在设置中填写 Gemini API Key');
        }
        const slot = sources.length > 1 ? serializeTranslationSlots(sources) : undefined;
        const packet = protectGlossaryText(slot?.payload ?? sources[0] ?? '', glossary, 'zotero');
        const serviceKey = protocol === 'claude' ? services.claude : services.gemini;
        const current = buildProviderSnapshot(serviceKey, settings, sourceLanguage, targetLanguage, effectiveModel, customProxy, packet.tokens);
        const contextParts = [request.pageContext?.trim(), request.discourseContext?.trim()].filter(Boolean) as string[];
        const effectiveContext = contextParts.length > 0 ? contextParts.join('\n\n') : undefined;
        const providerReq = attachTranslationProviderConfig({
            origin: packet.text,
            pageContext: effectiveContext,
            summarySystemPrompt: buildStyleSystemPrompt(settings.translationStyle, settings.customPrompt),
            serviceOverride: serviceKey,
            modelOverride: effectiveModel,
            sourceLanguage,
            targetLanguage,
            thinkingOverride: settings.thinkingEffort ?? 'auto',
            abortSignal: activeSignal,
            requestTimeoutMs: Math.min(timeoutMs, request.timeout ?? timeoutMs),
        }, current);
        const rawResult = await withScopedRuntimeFetch(sendCredentialSafeFetch, () =>
            protocol === 'claude' ? claudeProvider(providerReq) : geminiProvider(providerReq));
        activeSignal.throwIfAborted();
        const restored = packet.restore(stripAllReasoning(String(rawResult ?? '')));
        if (!restored.trim()) throw new Error('翻译服务没有返回有效译文');
        if (!slot) return [restored];
        const values = parseTranslationSlots(slot, restored);
        if (!values) throw new LlmTransportError('模型未完整保留文档分段，正在改为逐段翻译', {
            code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', kind: 'response', retryable: false,
        });
        return values;
    };

    const translateViaOpenAICompatible = async (
        sources: string[],
        sourceLanguage: string,
        targetLanguage: string,
        request: DocumentTranslationRequestOptions,
        activeSignal: AbortSignal,
    ): Promise<string[]> => {
        const rawEndpoint = resolveEffectiveEndpoint(settings.service, settings.endpoint);
        const endpoint = normalizeCompatibleEndpoint(rawEndpoint);
        const effectiveModel = resolveEffectiveModel(settings.service, settings.model);
        if (!effectiveModel || /[\u0000-\u001f]/u.test(effectiveModel)) {
            throw new Error('请在设置中填写有效的模型名称');
        }
        if (serviceDef.requiresApiKey && !settings.apiKey) {
            throw new Error(`请在设置中填写 ${serviceDef.labelZh} 的 API Key`);
        }
        const parsedEndpoint = parseChatCompletionsEndpoint(endpoint);
        const compatibleTransport: RuntimeFetch = async (input, init) => {
            const response = await sendCredentialSafeFetch(parsedEndpoint.exactEndpoint ?? input, init);
            if (NULL_BODY_STATUSES.has(response.status)) {
                return buildSyntheticResponse(response, null);
            }
            if (!response.ok) {
                const bounded = await readBoundedBytes(response, MAX_ERROR_BODY_BYTES);
                return buildSyntheticResponse(response, bounded);
            }
            const rawBytes = await readBoundedBytes(response, MAX_SUCCESS_BODY_BYTES);
            const rawText = new TextDecoder().decode(rawBytes);
            let parsed: unknown;
            try {parsed = JSON.parse(rawText);} catch {
                return buildSyntheticResponse(response, rawText);
            }
            const normalized = normalizeCompatiblePayload(parsed);
            return buildSyntheticResponse(response, JSON.stringify(normalized));
        };
        const slot = sources.length > 1 ? serializeTranslationSlots(sources) : undefined;
        const packet = protectGlossaryText(slot?.payload ?? sources[0] ?? '', glossary, 'zotero');
        const thinkingEffort = settings.thinkingEffort ?? 'auto';
        const current = buildProviderSnapshot(services.custom, settings, sourceLanguage, targetLanguage, effectiveModel, endpoint, packet.tokens);
        const contextParts = [request.pageContext?.trim(), request.discourseContext?.trim()].filter(Boolean) as string[];
        const effectiveContext = contextParts.length > 0 ? contextParts.join('\n\n') : undefined;
        const body = JSON.parse(commonMsgTemplate({
            current,
            origin: packet.text,
            context: effectiveContext,
            systemPrompt: buildStyleSystemPrompt(settings.translationStyle, settings.customPrompt),
            serviceOverride: services.custom,
            targetLanguage,
            sourceLanguage,
            modelOverride: effectiveModel,
            thinkingOverride: thinkingEffort,
        })) as Record<string, unknown>;
        const result = await standaloneOpenAIExecution.run({
            endpoint: parsedEndpoint,
            apiKey: settings.apiKey || undefined,
            requestBody: {...body, stream: false},
            fetch: compatibleTransport,
            signal: activeSignal,
            maxRetries: 0,
        });
        activeSignal.throwIfAborted();
        const restored = packet.restore(stripAllReasoning(result));
        if (!restored.trim()) throw new Error('翻译服务没有返回有效译文');
        if (!slot) return [restored];
        const values = parseTranslationSlots(slot, restored);
        if (!values) throw new LlmTransportError('模型未完整保留文档分段，正在改为逐段翻译', {
            code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', kind: 'response', retryable: false,
        });
        return values;
    };

    async function translate(sources: string[], _context: string, request: DocumentTranslationRequestOptions): Promise<string[]> {
        const signal = request.signal;
        signal?.throwIfAborted();
        const sourceLanguage = request.sourceLanguage ?? settings.sourceLanguage;
        const targetLanguage = request.targetLanguage ?? settings.targetLanguage;
        const enableNativeBatch = request.enableNativeBatch !== false;
        try {
            return await withRequestBudget(async activeSignal => {
                switch (serviceDef.protocol) {
                    case 'free-pool':
                        return await translateViaFreePool(sources, sourceLanguage, targetLanguage, activeSignal, enableNativeBatch);
                    case 'microsoft':
                        return await runWithGlossaryBatch(
                            sources,
                            activeSignal,
                            (texts, allowBatch) => translateMicrosoftTextsWithTransport(
                                sendCredentialSafeFetch, texts, sourceLanguage, targetLanguage, activeSignal, allowBatch,
                            ),
                            enableNativeBatch,
                        );
                    case 'google':
                        return await runWithGlossaryBatch(
                            sources,
                            activeSignal,
                            (texts, allowBatch) => withScopedRuntimeFetch(sendPublicFreeFetch, async () => {
                                if (allowBatch && texts.length > 1) {
                                    return await translateGoogleOwnerTexts(texts, sourceLanguage, targetLanguage, activeSignal, undefined, timeoutMs);
                                }
                                const out: string[] = [];
                                for (const t of texts) {
                                    activeSignal.throwIfAborted();
                                    out.push(await translateGoogleText(t, sourceLanguage, targetLanguage, activeSignal, false, timeoutMs));
                                }
                                return out;
                            }),
                            enableNativeBatch,
                        );
                    case 'bilibili':
                        return await runSingleProtectedEach(sources, activeSignal, async (text, tokens) => {
                            const snapshot = buildProviderSnapshot(services.bilibili, settings, sourceLanguage, targetLanguage, '', '', tokens);
                            const req = attachTranslationProviderConfig({
                                origin: text, sourceLanguage, targetLanguage, abortSignal: activeSignal,
                            }, snapshot);
                            return await withScopedRuntimeFetch(sendPublicFreeFetch, () => translateBilibiliFree(req));
                        });
                    case 'iflyrec':
                        return await runWithGlossaryBatch(
                            sources,
                            activeSignal,
                            (texts, allowBatch) => withScopedRuntimeFetch(sendPublicFreeFetch, async () => {
                                if (allowBatch && texts.length > 1) {
                                    return await translateIflyrecBatch(texts, sourceLanguage, targetLanguage, activeSignal);
                                }
                                const out: string[] = [];
                                for (const t of texts) {
                                    activeSignal.throwIfAborted();
                                    out.push(await translateExtendedFreeWebText('iflyrecFree', t, sourceLanguage, targetLanguage, activeSignal));
                                }
                                return out;
                            }),
                            enableNativeBatch,
                        );
                    case 'volcengine-free':
                        return await runSingleProtectedEach(sources, activeSignal, text =>
                            withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                                translateFreeWebText('volcengineFree', text, sourceLanguage, targetLanguage, activeSignal)));
                    case 'alibaba-free':
                        return await runSingleProtectedEach(sources, activeSignal, text =>
                            withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                                translateOfficialFreeWebText('alibabaFree', text, sourceLanguage, targetLanguage, activeSignal)));
                    case 'lara-free':
                        return await runSingleProtectedEach(sources, activeSignal, text =>
                            withScopedRuntimeFetch(sendPublicFreeFetch, () =>
                                translateOfficialFreeWebText('laraFree', text, sourceLanguage, targetLanguage, activeSignal)));
                    case 'vivaldi-free':
                        return await runWithGlossaryBatch(
                            sources,
                            activeSignal,
                            (texts, allowBatch) => withScopedRuntimeFetch(sendPublicFreeFetch, async () => {
                                if (allowBatch && texts.length > 1) {
                                    return await translateVivaldiBatch(texts, sourceLanguage, targetLanguage, activeSignal);
                                }
                                const out: string[] = [];
                                for (const t of texts) {
                                    activeSignal.throwIfAborted();
                                    out.push(await translateExtendedFreeWebText('vivaldiFree', t, sourceLanguage, targetLanguage, activeSignal));
                                }
                                return out;
                            }),
                            enableNativeBatch,
                        );
                    case 'deepl': {
                        if (!settings.apiKey) throw new Error('请在设置中填写 DeepL API Key');
                        const customProxy = settings.endpoint ? normalizeServiceEndpoint('deepl', settings.endpoint) : '';
                        return await runWithGlossaryBatch(
                            sources,
                            activeSignal,
                            (texts, allowBatch) => withScopedRuntimeFetch(sendCredentialSafeFetch, async () => {
                                const snapshot = buildProviderSnapshot(services.deepL, settings, sourceLanguage, targetLanguage, '', customProxy);
                                const req = attachTranslationProviderConfig({
                                    origin: texts,
                                    sourceLanguage,
                                    targetLanguage,
                                    serviceOverride: services.deepL,
                                    enableNativeBatch: allowBatch,
                                    abortSignal: activeSignal,
                                }, snapshot);
                                const res = await deeplProvider(req);
                                return Array.isArray(res) ? res.map(String) : [String(res)];
                            }),
                            enableNativeBatch,
                        );
                    }
                    case 'deeplx':
                        return await translateViaDeeplx(sources, sourceLanguage, targetLanguage, activeSignal);
                    case 'claude':
                        return await translateViaNativeAi('claude', sources, sourceLanguage, targetLanguage, request, activeSignal);
                    case 'gemini':
                        return await translateViaNativeAi('gemini', sources, sourceLanguage, targetLanguage, request, activeSignal);
                    case 'openai-compatible':
                    default:
                        return await translateViaOpenAICompatible(sources, sourceLanguage, targetLanguage, request, activeSignal);
                }
            }, signal, Math.min(timeoutMs, request.timeout ?? timeoutMs));
        } catch (error) {
            if (signal?.aborted) throw new DOMException('翻译已取消', 'AbortError');
            if (isTimeoutError(error)) {
                throw new LlmTransportError('翻译请求超时，请重试或更换服务', {kind: 'timeout', retryable: true});
            }
            if (error instanceof LlmTransportError || (error as {code?: unknown})?.code === 'GLOSSARY_PLACEHOLDER_INVALID') throw error;
            const http = error as {statusCode?: number; retryAfterMs?: number};
            if (settings.service === 'microsoft' && Number.isInteger(http?.statusCode)) {
                const status = http.statusCode!;
                if (status === 401 || status === 403) {
                    throw new LlmTransportError('微软公共翻译接口暂时拒绝访问，请稍后重试或切换为其他翻译服务', {
                        kind: 'authentication', statusCode: status, retryable: false, retryAfterMs: http.retryAfterMs,
                    });
                }
                const normalized = normalizeLlmTransportError(settings.service, error, [], false, {
                    message: `HTTP ${status}`, statusCode: status,
                    isRetryable: status === 408 || status === 429 || status >= 500,
                });
                throw new LlmTransportError(normalized.message, {...normalized, retryAfterMs: http.retryAfterMs});
            }
            throw standaloneOpenAIExecution.normalizeError(
                settings.service,
                error,
                [settings.apiKey, settings.endpoint].filter(Boolean),
                false,
            );
        }
    }

    const segments = createDocumentSegmentTranslator({
        waitUntilReady: () => undefined,
        getDefaultService: () => settings.service,
        getDefaultModel: () => resolveEffectiveModel(settings.service, settings.model),
        getRequestTimeout: () => timeoutMs,
        supportsBatch: service => getZoteroServiceDefinition(service as ZoteroServiceId).supportsNativeBatch,
        supportsAIMultiSegment: service => serviceIsAi(service as ZoteroServiceId),
        translateText: async (source, context, request) => (await translate([source], context, request))[0],
        translateTextBatch: translate,
    });
    return {
        segments,
        selection: async (text: string, signal: AbortSignal) => {
            const source = text.trim();
            if (!source || source.length > 30_000) throw new Error('请选择不超过 30000 字符的正文');
            return (await translate([source], '', {signal, pageContext: ''}))[0];
        },
    };
}

/** 发送极小样本验证翻译接口、模型与密钥配置，避免解析大 PDF 后才暴露配置错误。 */
export async function testZoteroTranslationConnection(
    rawSettings: TranslationSettings,
    options: ZoteroTranslationOptions = {},
    signal?: AbortSignal,
): Promise<string> {
    const activeSignal = signal ?? new AbortController().signal;
    const translator = createZoteroTranslator(rawSettings, {
        ...options,
        timeoutMs: Math.min(options.timeoutMs ?? 20_000, 30_000),
    });
    return await translator.selection('Hello', activeSignal);
}
