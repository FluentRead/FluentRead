/**
 * @file src/core/translation/localInference.ts
 *
 * 文件职责：约束本地小模型的输入长度和异常输出。
 * 主要内容：在不跨换行/段落的前提下贪心打包连续句子、提供混元官方翻译提示词与重复输出检查，减少多余分块推理并避免小模型陷入重复生成。
 * 模块边界：只处理文本，不加载模型、不修改宿主 DOM，也不把无效结果标记为成功。
 */
import {HUNYUAN_LANGUAGE_NAMES} from '@/src/core/config/localTranslation';

const LINE_BREAK_PATTERN = /[\r\n]/u;

export function splitLocalTranslationText(text: string, maxLength = 480): string[] {
    // 至少容纳一个 UTF-16 代理对，否则退让边界会得到零长度并反复切同一段。
    if (!Number.isSafeInteger(maxLength) || maxLength < 2) throw new RangeError('LOCAL_TRANSLATION_INVALID_CHUNK_LENGTH');
    const result: string[] = [];
    let current = '';
    const flush = () => {
        if (!current) return;
        result.push(current);
        current = '';
    };
    const segments = new Intl.Segmenter(undefined, {granularity: 'sentence'}).segment(text);
    for (const {segment} of segments) {
        if (segment.length > maxLength) {
            flush();
            let rest = segment;
            while (rest.length > maxLength) {
                const prefix = rest.slice(0, maxLength);
                const boundary = Math.max(prefix.lastIndexOf(' '), prefix.lastIndexOf('，') + 1, prefix.lastIndexOf(',') + 1);
                let end = boundary > maxLength / 2 ? boundary : maxLength;
                if (/[\uD800-\uDBFF]/u.test(rest[end - 1]!)) end--;
                result.push(rest.slice(0, end));
                rest = rest.slice(end);
            }
            current = rest;
            continue;
        }
        // 在不超过上限且不跨换行/段落边界时，将连续句子合并为单次推理块；紧跟在段落后的纯空白换行段可随当前段收尾。
        if (current && (current.length + segment.length > maxLength || (Boolean(segment.trim()) && LINE_BREAK_PATTERN.test(current)))) {
            flush();
        }
        current += segment;
    }
    flush();
    return result;
}

export function hunyuanTranslationPrompt(text: string, source: string, target: string): string {
    const targetName = HUNYUAN_LANGUAGE_NAMES[target];
    if (!targetName) throw new Error('LOCAL_TRANSLATION_LANGUAGE_UNSUPPORTED');
    if (target.startsWith('zh')) {
        const name = target === 'zh-Hant' ? '繁体中文' : '简体中文';
        if (text.includes(' §0§ ')) {
            // API 文档中的 “X method of Y instances” 直译需要对调两个代码节点。
            // 改用同序的插入语，避免小模型保留编号却把方法名译成了实例名。
            const sentence = text
                .replace(/^(The §0§ (?:method|(?:accessor )?property)) of (§1§ (?:instances|values)) /u, '$1, used with $2, ')
                // 单词链接紧贴结束标记，避免译文跑到链接外（如 chain 只链接到“将”）。
                .replace(/(§\d+§ [a-z]+) (?=§\d+§)/giu, '$1');
            return `请将以下文本准确翻译为${name}。\n你必须在译文中保留等量的分隔符，绝对不可遗漏、转义或翻译该符号，并注意分隔符的位置。\n\n${sentence}`;
        }
        // 混元的术语模板比泛泛要求“保留专名”更可靠。将固定中文指令置于最前、动态术语置于文本前，以保持 Wllama cache_prompt KV 前缀命中。
        const terms = [...new Set(text.match(/\b[A-Za-z]*[a-z][A-Z][A-Za-z]*\b|\b[A-Z]{2,}[a-z]+[A-Za-z]*\b/gu))].slice(0, 4);
        const reference = terms.length ? `参考下面的翻译：\n${terms.map(term => `${term} 翻译成 ${term}`).join('\n')}\n\n` : '';
        return `将以下文本翻译为${name}，注意只需要输出翻译后的结果，不要额外解释：\n\n${reference}${text}`;
    }
    if (source.startsWith('zh') && target === 'en') {
        return `将以下文本翻译为英语，注意只需要输出翻译后的结果，不要额外解释：\n\n${text}`;
    }
    return `Translate the following text into ${targetName}. Note that you should only output the translated result without any additional explanation:\n\n${text}`;
}

/** 按原顺序回填混元的短编号。缺项、乱序或损坏时交回原有的逐槽翻译。 */
export function decodeHunyuanPhrase(result: unknown, sources: readonly string[], target: string): string[] | undefined {
    if (typeof result !== 'string') return;
    const parts = result.split(/§(\d+)§/u);
    if (parts.length !== sources.length * 2 - 1) return;
    const values: string[] = [];
    for (let i = 0; i < sources.length; i++) {
        if (i && parts[2 * i - 1] !== String(i - 1)) return;
        let value = parts[2 * i]!.trim();
        // 中文常省译独立的定冠词，首槽补回“该”，不移动后面的代码或链接。
        if (!value && i === 0 && /^the$/iu.test(sources[0]!) && /^zh(?:-Hans|-CN)?$/iu.test(target)) value = '该';
        if (!value || value.includes('§')) return;
        values.push(value);
    }
    return values;
}

export function assertLocalTranslationOutput(text: string, source: string): void {
    if (!text.trim()) throw new Error('LOCAL_TRANSLATION_EMPTY');
    const repeated = /(.{1,32}?)\1{9,}/gu;
    for (const match of text.matchAll(repeated)) {
        if (match[0].trim().length >= 16 && !source.includes(match[0])) {
            throw new Error('LOCAL_TRANSLATION_REPETITION');
        }
    }
}
