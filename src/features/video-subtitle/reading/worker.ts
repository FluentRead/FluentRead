/**
 * @file src/features/video-subtitle/reading/worker.ts
 * 文件职责：在扩展自有 Worker 中校验并执行视频字幕读音标注。
 * 主要内容：支持单条与有界批量请求，按请求语言延迟加载本地引擎，词典下载来源和版本由本地数据层固定，字幕只在本机处理，结果以纯 DTO 回复；异常不会终止消息循环。
 * 模块边界：不读取网页、用户配置或页面提供的下载来源，不决定媒体代次；请求所有权和 Worker 释放由离屏编排控制。
 */
import {
  isReadingAnnotationWorkerBatchRequest,
  isReadingAnnotationWorkerRequest,
  type ReadingAnnotationBatchItemOutcome,
  type ReadingAnnotationWorkerBatchResponse,
  type ReadingAnnotationWorkerResponse,
  type VideoReadingAnnotation,
} from '@/src/core/messaging/readingAnnotation';
import {isMessageRecord} from '@/src/core/messaging/validation';
import {annotateReading} from './engine';

const RESULT_CACHE_MAX_ENTRIES = 512;

interface ReadingWorkerScope {
  location: {href: string};
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  postMessage(message: ReadingAnnotationWorkerResponse | ReadingAnnotationWorkerBatchResponse): void;
}

function isCancelMessage(value: unknown): value is {type: 'cancel'; id: number} {
  return isMessageRecord(value)
    && value.type === 'cancel'
    && typeof value.id === 'number'
    && Number.isSafeInteger(value.id)
    && value.id > 0;
}

export function startReadingAnnotationWorker(scope: ReadingWorkerScope): void {
  const resultCache = new Map<string, VideoReadingAnnotation | null>();
  const cancelledIds = new Set<number>();

  const readAnnotated = async (
    text: string,
    language: Parameters<typeof annotateReading>[1],
    dictionaryUrl: string,
  ): Promise<VideoReadingAnnotation | null> => {
    const cacheKey = `${dictionaryUrl}|${language}|${text}`;
    if (resultCache.has(cacheKey)) {
      const cached = resultCache.get(cacheKey)!;
      resultCache.delete(cacheKey);
      resultCache.set(cacheKey, cached);
      return cached;
    }
    const result = await annotateReading(text, language, dictionaryUrl);
    if (result !== null) {
      if (resultCache.size >= RESULT_CACHE_MAX_ENTRIES) {
        resultCache.delete(resultCache.keys().next().value!);
      }
      resultCache.set(cacheKey, result);
    }
    return result;
  };

  scope.addEventListener('message', event => {
    const request: unknown = event.data;
    if (isCancelMessage(request)) {
      cancelledIds.add(request.id);
      return;
    }
    const dictionaryUrl = new URL('./reading-dictionary/ja/', scope.location.href).href;
    if (isReadingAnnotationWorkerBatchRequest(request)) {
      void (async () => {
        const results: ReadingAnnotationBatchItemOutcome[] = [];
        try {
          for (const item of request.items) {
            if (cancelledIds.has(request.id)) return;
            try {
              const result = await readAnnotated(item.text, item.language, dictionaryUrl);
              results.push({ok: true, result});
            } catch {
              results.push({ok: false, error: '读音暂不可用'});
            }
          }
          if (cancelledIds.has(request.id)) return;
          scope.postMessage({id: request.id, ok: true, results} satisfies ReadingAnnotationWorkerBatchResponse);
        } finally {
          cancelledIds.delete(request.id);
        }
      })();
      return;
    }
    if (!isReadingAnnotationWorkerRequest(request)) return;
    void readAnnotated(request.text, request.language, dictionaryUrl)
      .then(result => scope.postMessage({id:request.id,ok:true,result} satisfies ReadingAnnotationWorkerResponse),
        () => scope.postMessage({id:request.id,ok:false,error:'读音暂不可用'} satisfies ReadingAnnotationWorkerResponse));
  });
}
