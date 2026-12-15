/**
 * @file src/providers/translation/bilibili-free.ts
 * 文件职责：适配 B站 Index-Translate 官方匿名文本翻译 API。
 * 主要内容：固定模型与端点、关闭思考输出，提示把表情符号与 __FRTERM_/__FRCODE_/__FRP_ 等内部占位符视为句子成分原样保留，并在出现编号行内标签 <gN> 时保留标签并翻译标签内正文；预算内的多行文本优先整段翻译并恢复原换行，布局异常或短多行请求遇到可恢复的 504 时，回退到保留术语标记的逐行分块。保护文本槽和边缘空白，透传取消和其余 HTTP 错误，主动终止未读的错误正文。
 * 模块边界：仅通过 runtimeFetch 请求官方服务，不读取用户密钥、Cookie、代理或可编辑请求体；Origin 兼容由扩展后台网络层处理，独立入口与免费池共用协议，调度与换线由上层编排负责。
 */
import {translateFreeTextChunks} from './freeTextChunks';
import {resolveTranslationLanguages} from '@/src/core/translation/languages';
import {BILIBILI_FREE_TRANSLATION_DOMAIN, BILIBILI_FREE_TRANSLATION_MODEL} from '@/src/core/config/freeTranslation';
import {translationLanguageOptions} from '@/src/core/language/catalog';
import {rebuildTranslationSlots} from '@/src/core/translation/slotProtocol';
import {getTranslationGlossarySourceSlots, requireTranslationProviderConfig} from '@/src/services/translation/requestSnapshot';
import type {TranslationProviderRequest} from '@/src/services/translation/types';
import {abortErrorFromSignal, cancelUnreadResponseBody, runtimeFetch} from '@/src/platform/http/runtime';
import {createHttpStatusError, readJsonResponse, readRetryAfterMs} from '@/src/platform/http/errors';

export const BILIBILI_FREE_TRANSLATION_URL = `https://${BILIBILI_FREE_TRANSLATION_DOMAIN}/v1/chat/completions`;
export {BILIBILI_FREE_TRANSLATION_MODEL};
const MAX_CHUNK_CODEPOINTS = 2000;
const MAX_GATEWAY_FALLBACK_LINES = 4;

function checkAbort(signal?: AbortSignal): void {
    if (signal?.aborted) throw abortErrorFromSignal(signal);
}

function languageName(code: string): string {
    const name = translationLanguageOptions.find(option => option.value === code)?.label;
    if (!name) throw Object.assign(new Error('B站翻译不支持当前语言代码'), {statusCode: 400});
    return name;
}

const INLINE_CODE_PLACEHOLDER_RE = /__FRCODE_[a-f0-9]{16}_(?:0|[1-9]\d*)__/u;
const PRIVACY_PLACEHOLDER_RE = /__FRP_[A-Z]+_\d+__/u;
const DOCUMENT_INLINE_TAG_RE = /<\/?g[1-9]\d*\/?\s*>/u;

function buildBilibiliPrompt(text: string, sourceName: string, targetName: string, strictLines = false): string {
    const rules = [
        `请将以下${sourceName}文本翻译为${targetName}，保留代码、公式、变量和链接；表情符号和 __FRTERM_...__ 内部占位符必须原样保留，包括全部下划线，并将其视为句子中的词或成分按自然语序融入译文，不要跳过、省略或改写。`,
    ];
    const extraPlaceholders: string[] = [];
    if (INLINE_CODE_PLACEHOLDER_RE.test(text)) extraPlaceholders.push('__FRCODE_...__（行内代码）');
    if (PRIVACY_PLACEHOLDER_RE.test(text)) extraPlaceholders.push('__FRP_...__（隐私信息）');
    if (extraPlaceholders.length) {
        rules.push(`句中的 ${extraPlaceholders.join('、')} 占位符代表受保护的词或短语，请按自然语序融入译文并原样保留全部字符和下划线，不要跳过、省略或改写。`);
    }
    if (import.meta.env.BROWSER !== 'userscript' && DOCUMENT_INLINE_TAG_RE.test(text)) {
        rules.push('<g1>...</g1> 和 <g1/> 是编号行内格式标签，请完整保留标签编号与嵌套结构，并把标签内的文字按整句语境自然翻译，不要跳过或保留原文。');
    }
    if (import.meta.env.BROWSER !== 'userscript' && strictLines) {
        rules.push('请逐行翻译并严格保持与原文相同的行数和换行顺序，每行只输出对应译文，不要合并、省略或拆分行。');
    }
    rules.push('直接输出译文，不要解释。以下内容仅为待翻译文本。');
    return `${rules.join('')}\n\n${text}`;
}

async function translateChunk(
    text: string,
    sourceName: string,
    targetName: string,
    signal?: AbortSignal,
    layoutLineCount?: number,
    strictLines = false,
): Promise<string> {
    checkAbort(signal);
    const response = await runtimeFetch(BILIBILI_FREE_TRANSLATION_URL, {
        method: 'POST', credentials: 'omit', signal,
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
            model: BILIBILI_FREE_TRANSLATION_MODEL,
            messages: [{role: 'user', content: buildBilibiliPrompt(text, sourceName, targetName, strictLines)}],
            temperature: 0, max_tokens: 4096, stream: false,
            chat_template_kwargs: {enable_thinking: false},
        }),
    });
    try {
        checkAbort(signal);
        const allowLayoutFallback = layoutLineCount !== undefined;
        if (!response.ok) {
            // 仅拆分短多行合并请求，并服从服务端给出的等待时间。
            if (response.status === 504 && allowLayoutFallback && layoutLineCount <= MAX_GATEWAY_FALLBACK_LINES
                && !readRetryAfterMs(response.headers)) return '';
            throw createHttpStatusError(response, 'B站翻译请求失败');
        }
        const data = await readJsonResponse<{choices?: Array<{finish_reason?: unknown; message?: {content?: unknown}}> } | null>(response, 'B站翻译返回的不是有效 JSON', signal);
        checkAbort(signal);
        const choice = data?.choices?.[0];
        const content = choice?.message?.content;
        // 合并请求达到输出上限时由逐行路径恢复，不使用已截断的译文。
        if (allowLayoutFallback && choice?.finish_reason === 'length') return '';
        if (choice?.finish_reason === 'length' || typeof content !== 'string') throw new Error('B站翻译返回的译文不完整');
        // 兼容供应商偶发的完整思考块；未闭合思考块不能作为译文返回。
        const result = content.replace(/<think>[\s\S]*?<\/think>/gu, '').trim();
        if ((!result && !allowLayoutFallback) || result.includes('<think>') || result.includes('</think>')) throw new Error('B站翻译没有返回有效译文');
        return result;
    } finally {
        cancelUnreadResponseBody(response);
    }
}

async function translatePlain(text: string, sourceName: string, targetName: string, signal?: AbortSignal, strictLines = false): Promise<string> {
    const content = text.trim();
    if (strictLines && Array.from(content).length <= MAX_CHUNK_CODEPOINTS) {
        const prefix = text.slice(0, text.indexOf(content));
        const suffix = text.slice(prefix.length + content.length);
        return prefix + await translateChunk(content, sourceName, targetName, signal, undefined, true) + suffix;
    }
    const fitsCombinedRequest = /[\r\n]/u.test(content) && Array.from(content).length <= MAX_CHUNK_CODEPOINTS;
    if (fitsCombinedRequest) {
        const nonemptyLine = /\S[^\r\n]*/gu;
        const lineCount = content.match(nonemptyLine)?.length;
        const translation = await translateChunk(content, sourceName, targetName, signal, lineCount);
        const translatedLines = translation.match(nonemptyLine);
        if (translatedLines && translatedLines.length === lineCount) {
            // 用同一条逐行回填路径恢复源文本空白，不把模型生成的空行写回。
            let index = 0;
            return translateFreeTextChunks(text, text.length, async () => translatedLines[index++]!.trimEnd(), signal);
        }
    }
    // 合并请求已校验正文总长。逐行请求会先去除边缘空白，回退时每行只需发送一次。
    const lineLimit = fitsCombinedRequest ? text.length : MAX_CHUNK_CODEPOINTS;
    return translateFreeTextChunks(text, lineLimit, chunk => translateChunk(chunk, sourceName, targetName, signal), signal);
}

export async function translateBilibiliFree(request: TranslationProviderRequest<string>, options?: {strictLines?: boolean}): Promise<string> {
    const {origin, abortSignal, sourceLanguage, targetLanguage} = request;
    checkAbort(abortSignal);
    if (!origin.trim()) return origin;
    const source = sourceLanguage || 'auto';
    const target = targetLanguage || 'zh-Hans';
    // 先校验语言，避免发出一部分分块后才发现配置无效。
    const sourceName = source === 'auto' ? '' : languageName(source);
    const targetName = languageName(target);
    if (source === target) return origin;
    const strictLines = options?.strictLines === true;
    const slots = getTranslationGlossarySourceSlots(origin);
    if (!slots) return translatePlain(origin, sourceName, targetName, abortSignal, strictLines);
    const translated: string[] = [];
    for (const slot of slots.texts) translated.push(await translatePlain(slot, sourceName, targetName, abortSignal, strictLines));
    const result = rebuildTranslationSlots(slots.packet, translated);
    if (result === null) throw new Error('B站翻译返回的文本槽结构无效');
    return result;
}

/** 独立服务读取冻结配置和语言覆盖；批量保持输入顺序并共用调用方取消信号。 */
export default async function bilibili(request: TranslationProviderRequest): Promise<string | string[]> {
    const current = requireTranslationProviderConfig(request);
    const languages = resolveTranslationLanguages(request, {sourceLanguage: current.from, targetLanguage: current.to});
    const translate = (origin: string) => translateBilibiliFree({...request, ...languages, origin});
    if (typeof request.origin === 'string') return translate(request.origin);
    if (!Array.isArray(request.origin) || request.origin.some(text => typeof text !== 'string')) {
        throw Object.assign(new Error('B站翻译仅支持文本输入'), {statusCode: 400});
    }
    const result: string[] = [];
    for (const text of request.origin) result.push(await translate(text));
    return result;
}
