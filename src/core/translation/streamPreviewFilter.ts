/**
 * @file src/core/translation/streamPreviewFilter.ts
 * 文件职责：为单条 AI 译文流式预览提供纯增量过滤状态机，剥离推理思考标签并缓冲不完整标签片段。
 * 主要内容：导出 createTokenStreamPreviewFilter，在流式分片到达时大小写不敏感地剔除 `<think>...</think>` 区块，使用 O(1) 尾部前缀检测缓冲可能属于开始/结束标签的残片以避免标签闪烁，裁剪首个可见字符前的前导空白，并支持 flush 与 reset。
 * 模块边界：本文件属于零副作用的 core 纯算法模块，不依赖配置、DOM、网络或扩展运行时，可由后台传输层与单元测试直接复用。
 */

export interface TokenStreamPreviewFilter {
    push(chunk: string): string;
    flush(): string;
    reset(): void;
}

const OPEN_TAG = '<think>';
const CLOSE_TAG = '</think>';
const OPEN_TAG_RE = /<think>/i;
const CLOSE_TAG_RE = /<\/think>/i;

function trailingTagPrefixLength(text: string, tag: string): number {
    const start = text.lastIndexOf('<');
    if (start === -1) return 0;
    const suffix = text.slice(start);
    if (suffix.length >= tag.length) return 0;
    return tag.startsWith(suffix.toLowerCase()) ? suffix.length : 0;
}

/** 创建增量流式预览过滤器：实时过滤 `<think>...</think>`、缓冲半截标签并去除首个可见字前空白。 */
export function createTokenStreamPreviewFilter(): TokenStreamPreviewFilter {
    let inThink = false;
    let pending = '';
    let hasEmitted = false;

    const emitText = (text: string, out: string[]): void => {
        if (!text) return;
        if (!hasEmitted) {
            const trimmed = text.trimStart();
            if (!trimmed) return;
            hasEmitted = true;
            out.push(trimmed);
            return;
        }
        out.push(text);
    };

    return {
        push(chunk: string): string {
            if (!chunk) return '';
            let buffer = pending + chunk;
            pending = '';
            const out: string[] = [];

            while (buffer.length > 0) {
                if (inThink) {
                    const closeMatch = CLOSE_TAG_RE.exec(buffer);
                    if (closeMatch) {
                        buffer = buffer.slice(closeMatch.index + CLOSE_TAG.length);
                        inThink = false;
                        continue;
                    }
                    const keep = trailingTagPrefixLength(buffer, CLOSE_TAG);
                    pending = keep > 0 ? buffer.slice(buffer.length - keep) : '';
                    break;
                }

                const openMatch = OPEN_TAG_RE.exec(buffer);
                if (openMatch) {
                    emitText(buffer.slice(0, openMatch.index), out);
                    buffer = buffer.slice(openMatch.index + OPEN_TAG.length);
                    inThink = true;
                    continue;
                }

                const keep = trailingTagPrefixLength(buffer, OPEN_TAG);
                if (keep > 0) {
                    emitText(buffer.slice(0, buffer.length - keep), out);
                    pending = buffer.slice(buffer.length - keep);
                } else {
                    emitText(buffer, out);
                }
                break;
            }

            return out.join('');
        },

        flush(): string {
            if (inThink || !pending) {
                pending = '';
                return '';
            }
            const remainder = pending;
            pending = '';
            const out: string[] = [];
            emitText(remainder, out);
            return out.join('');
        },

        reset(): void {
            inThink = false;
            pending = '';
            hasEmitted = false;
        },
    };
}
