/**
 * @file src/features/selection-translation/content/chinesePinyinClient.ts
 * 文件职责：在划词卡片中复用后台共享的 readingAnnotationWorker 查询带声调汉语拼音，避免将 pinyin-pro 打入内容脚本或脚本版构建。
 * 主要内容：经 fluentReadAnnotateVideoReading / fluentReadCancelVideoReading 发起带 AbortSignal 取消的只读注音请求，并规范化返回拼音；非扩展环境或失败时静默返回 null。
 * 模块边界：不加载 pinyin-pro 或任何词典数据，不耦合 video-subtitle 内容模块；失败不会影响划词翻译或自定义 MDict/StarDict 词典卡片。
 */
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {sendRuntimeMessage} from '@/src/platform/browser/runtimeMessages';
import {formatChinesePinyinAnnotation, shouldRequestChinesePinyin} from '../domain/chinesePinyin';

const createRequestId = (): string =>
    `sel-pinyin:${crypto.randomUUID?.() || `${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`}`;

/** 查询选中汉字/词语的带声调拼音；非中文、脚本版、已取消或后台不可用时返回 null。 */
export async function lookupChineseSelectionPinyin(
    text: string,
    sourceLanguage: string,
    signal: AbortSignal,
): Promise<string | null> {
    if (!browserCapabilities.extensionDom) return null;
    if (signal.aborted || !shouldRequestChinesePinyin(text, sourceLanguage)) return null;

    const requestId = createRequestId();
    let rejectAbort!: () => void;
    const aborted = new Promise<null>((resolve) => {
        rejectAbort = () => resolve(null);
    });
    const onAbort = (): void => {
        void sendRuntimeMessage({type: 'fluentReadCancelVideoReading', requestId}).catch(() => undefined);
        rejectAbort();
    };
    signal.addEventListener('abort', onAbort, {once: true});
    try {
        const raw = await Promise.race([
            sendRuntimeMessage({
                type: 'fluentReadAnnotateVideoReading',
                text: text.trim(),
                language: 'zh',
                requestId,
            }),
            aborted,
        ]);
        if (signal.aborted || !raw || typeof raw !== 'object') return null;
        const envelope = raw as {success?: unknown; result?: {text?: unknown} | null};
        if (envelope.success !== true || !envelope.result) return null;
        return formatChinesePinyinAnnotation(envelope.result.text, text);
    } catch {
        return null;
    } finally {
        signal.removeEventListener('abort', onAbort);
    }
}
