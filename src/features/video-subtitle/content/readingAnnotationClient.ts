/**
 * @file src/features/video-subtitle/content/readingAnnotationClient.ts
 * 文件职责：将播放器单条与批量读音请求分流至本地规则快路径或扩展本地引擎。
 * 主要内容：俄/希/阿三种纯文字转写语言按需动态导入本地规则直接返回（零 IPC）；其余语言合并为有界批量或单条 runtime 消息，以独立请求标识传递取消并验证响应，拒绝取消后的迟到回包。
 * 模块边界：不加载重型词典或创建 Worker，不发送远程注音请求；后台统一管理本地资源与发送方隔离。
 */
import {sendRuntimeMessage} from '@/src/platform/browser/runtimeMessages';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {getReadingAnnotationLanguage, READING_ANNOTATION_SCHEMES} from '@/src/core/readingAnnotation';
import {
  parseReadingAnnotationBatchResponse,
  parseReadingAnnotationResponse,
  READING_ANNOTATION_BATCH_MAX_ITEMS,
  READING_ANNOTATION_BATCH_MAX_TOTAL_CHARACTERS,
  type ReadingAnnotationBatchItemOutcome,
  type ReadingAnnotationInput,
  type VideoReadingAnnotation,
} from '@/src/core/messaging/readingAnnotation';

type WrittenLanguage = 'ru' | 'el' | 'ar';
const isWrittenLanguage = (language: string): language is WrittenLanguage =>
  language === 'ru' || language === 'el' || language === 'ar';
const abortError = () => new DOMException('读音标注已取消', 'AbortError');
const createRequestId = () => `reading:${crypto.randomUUID?.() || `${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`}`;

function formatWrittenAnnotation(reading: string, text: string, language: WrittenLanguage): VideoReadingAnnotation | null {
  const normalized = reading.replace(/\s+([,.;!?，。！？、])/gu, '$1').replace(/[\s\u3000]+/gu, ' ').trim();
  return normalized && normalized !== text.trim()
    ? {text: normalized, language, scheme: READING_ANNOTATION_SCHEMES[language]}
    : null;
}

async function sendWithAbort(message: Record<string, unknown>, requestId: string, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) throw abortError();
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  const cancel = () => {
    void sendRuntimeMessage({type: 'fluentReadCancelVideoReading', requestId}).catch(() => undefined);
    rejectAbort(abortError());
  };
  signal.addEventListener('abort', cancel, {once: true});
  try {
    const raw = await Promise.race([sendRuntimeMessage(message), aborted]);
    if (signal.aborted) throw abortError();
    return raw;
  } finally { signal.removeEventListener('abort', cancel); }
}

export async function annotateVideoReading(text: string, language: string, signal: AbortSignal): Promise<VideoReadingAnnotation | null> {
  const resolved = getReadingAnnotationLanguage(text, language);
  if (!resolved) return null;
  if (!browserCapabilities.extensionDom) throw new Error('读音标注目前需要浏览器扩展版');
  if (signal.aborted) throw abortError();
  if (isWrittenLanguage(resolved)) {
    const {transliterateWritten} = await import('../reading/writtenTransliteration');
    if (signal.aborted) throw abortError();
    return formatWrittenAnnotation(transliterateWritten(text, resolved), text, resolved);
  }
  const requestId = createRequestId();
  const raw = await sendWithAbort({type: 'fluentReadAnnotateVideoReading', text, language: resolved, requestId}, requestId, signal);
  const response = parseReadingAnnotationResponse(raw);
  if (!response.success) throw new Error(response.error || '读音暂不可用');
  return response.result;
}

export async function annotateVideoReadingBatch(
  inputs: readonly ReadingAnnotationInput[],
  signal: AbortSignal,
): Promise<ReadingAnnotationBatchItemOutcome[]> {
  if (inputs.length === 0) return [];
  if (signal.aborted) throw abortError();
  const outcomes = new Array<ReadingAnnotationBatchItemOutcome>(inputs.length);
  const localEntries: Array<{index: number; text: string; language: WrittenLanguage}> = [];
  const remoteEntries: Array<{index: number; text: string; language: string}> = [];
  let needsExtension = false;
  for (let i = 0; i < inputs.length; i += 1) {
    const item = inputs[i]!;
    const resolved = getReadingAnnotationLanguage(item.text, item.language);
    if (!resolved) {
      outcomes[i] = {ok: true, result: null};
      continue;
    }
    needsExtension = true;
    if (isWrittenLanguage(resolved)) localEntries.push({index: i, text: item.text, language: resolved});
    else remoteEntries.push({index: i, text: item.text, language: resolved});
  }
  if (needsExtension && !browserCapabilities.extensionDom) throw new Error('读音标注目前需要浏览器扩展版');
  if (localEntries.length > 0) {
    const {transliterateWritten} = await import('../reading/writtenTransliteration');
    if (signal.aborted) throw abortError();
    for (const entry of localEntries) {
      outcomes[entry.index] = {ok: true, result: formatWrittenAnnotation(transliterateWritten(entry.text, entry.language), entry.text, entry.language)};
    }
  }
  if (remoteEntries.length === 0) return outcomes;
  const chunks: Array<typeof remoteEntries> = [];
  let current: typeof remoteEntries = [];
  let totalChars = 0;
  for (const entry of remoteEntries) {
    if (current.length > 0 && (current.length >= READING_ANNOTATION_BATCH_MAX_ITEMS || totalChars + entry.text.length > READING_ANNOTATION_BATCH_MAX_TOTAL_CHARACTERS)) {
      chunks.push(current);
      current = [];
      totalChars = 0;
    }
    current.push(entry);
    totalChars += entry.text.length;
  }
  chunks.push(current);
  for (const chunk of chunks) {
    if (signal.aborted) throw abortError();
    const requestId = createRequestId();
    try {
      if (chunk.length === 1) {
        const entry = chunk[0]!;
        const raw = await sendWithAbort({type: 'fluentReadAnnotateVideoReading', text: entry.text, language: entry.language, requestId}, requestId, signal);
        const response = parseReadingAnnotationResponse(raw);
        outcomes[entry.index] = response.success
          ? {ok: true, result: response.result}
          : {ok: false, error: response.error || '读音暂不可用'};
        continue;
      }
      const raw = await sendWithAbort({
        type: 'fluentReadAnnotateVideoReadingBatch',
        items: chunk.map(entry => ({text: entry.text, language: entry.language})),
        requestId,
      }, requestId, signal);
      const response = parseReadingAnnotationBatchResponse(raw);
      if (!response.success) throw new Error(response.error || '读音暂不可用');
      if (response.results.length !== chunk.length) throw new Error('批量读音标注结果无效');
      for (let i = 0; i < chunk.length; i += 1) {
        outcomes[chunk[i]!.index] = response.results[i]!;
      }
    } catch (error) {
      if (signal.aborted) throw abortError();
      const message = error instanceof Error && error.message ? error.message : '读音暂不可用';
      for (const entry of chunk) outcomes[entry.index] = {ok: false, error: message};
    }
  }
  return outcomes;
}
