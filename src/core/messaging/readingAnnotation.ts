/**
 * @file src/core/messaging/readingAnnotation.ts
 * 文件职责：定义视频字幕读音标注在内容脚本、后台、离屏页面与 Worker 之间的纯数据契约。
 * 主要内容：关联原文、语言、请求标识及罗马音结果，支持单条与有界批量请求（含条目级错误隔离），限制文本和标识长度，并校验成功、失败、空结果与 Worker 回包。
 * 模块边界：仅包含可序列化 DTO 与纯校验，不加载词典、转写引擎、浏览器或业务配置。
 */
import {inferenceResponse, type InferenceResponse} from './inference';
import {arrayOf, isMessageRecord, isNonEmptyString, isPositiveSafeInteger, parseMessage, shape, type Validator} from './validation';

const READING_ANNOTATION_LANGUAGES = ['ja', 'ko', 'zh', 'ru', 'el', 'ar', 'hi', 'th'] as const;
export const READING_ANNOTATION_BATCH_MAX_ITEMS = 16;
export const READING_ANNOTATION_BATCH_MAX_TOTAL_CHARACTERS = 12_000;
export interface VideoReadingAnnotation {text: string; language: string; scheme: string}
export interface ReadingAnnotationInput {text: string; language: string}
export interface ReadingAnnotationRequest extends ReadingAnnotationInput {requestId: string}
export interface ReadingAnnotationBatchRequest {items: ReadingAnnotationInput[]; requestId: string}
export type ReadingAnnotationBatchItemOutcome =
  | {ok: true; result: VideoReadingAnnotation | null}
  | {ok: false; error: string};
export type ReadingAnnotationCancellation = {requestId: string};
export type ReadingAnnotationResponse = InferenceResponse<{result: VideoReadingAnnotation | null}>;
export type ReadingAnnotationBatchResponse = InferenceResponse<{results: ReadingAnnotationBatchItemOutcome[]}>;
export interface ReadingAnnotationWorkerRequest extends ReadingAnnotationInput {id: number}
export interface ReadingAnnotationWorkerBatchRequest {id: number; items: ReadingAnnotationInput[]}
export type ReadingAnnotationWorkerResponse = {id: number; ok: true; result: VideoReadingAnnotation | null} | {id: number; ok: false; error: string};
export type ReadingAnnotationWorkerBatchResponse =
  | {id: number; ok: true; results: ReadingAnnotationBatchItemOutcome[]}
  | {id: number; ok: false; error: string};

const language: Validator<string> = (value): value is string => typeof value === 'string' && READING_ANNOTATION_LANGUAGES.some(item => item === value);
const text: Validator<string> = (value): value is string => isNonEmptyString(value) && value.length <= 3_000;
const resultText: Validator<string> = (value): value is string => isNonEmptyString(value) && value.length <= 12_000;
const scheme: Validator<string> = (value): value is string => isNonEmptyString(value) && value.length <= 64;
const requestId: Validator<string> = (value): value is string => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(value);
const isVideoReadingAnnotation = shape<VideoReadingAnnotation>({text: resultText, language, scheme});
export const isReadingAnnotationInput = shape<ReadingAnnotationInput>({text, language});
const batchItems: Validator<ReadingAnnotationInput[]> = (value): value is ReadingAnnotationInput[] => {
  if (!Array.isArray(value) || value.length === 0 || value.length > READING_ANNOTATION_BATCH_MAX_ITEMS) return false;
  let total = 0;
  for (const item of value) {
    if (!isReadingAnnotationInput(item)) return false;
    total += item.text.length;
    if (total > READING_ANNOTATION_BATCH_MAX_TOTAL_CHARACTERS) return false;
  }
  return true;
};
export const isReadingAnnotationResult: Validator<VideoReadingAnnotation | null> = (value): value is VideoReadingAnnotation | null => value === null || isVideoReadingAnnotation(value);
export const isReadingAnnotationBatchItemOutcome: Validator<ReadingAnnotationBatchItemOutcome> = (value): value is ReadingAnnotationBatchItemOutcome =>
  isMessageRecord(value)
  && (value.ok === true
    ? isReadingAnnotationResult(value.result)
    : value.ok === false && typeof value.error === 'string');
export const isReadingAnnotationBatchResults = arrayOf(isReadingAnnotationBatchItemOutcome);
export const isReadingAnnotationRequest = shape<ReadingAnnotationRequest>({text, language, requestId});
export const isReadingAnnotationBatchRequest = shape<ReadingAnnotationBatchRequest>({items: batchItems, requestId});
export const isReadingAnnotationCancellation = shape<ReadingAnnotationCancellation>({requestId});
export const isReadingAnnotationResponse = inferenceResponse(shape<{result: VideoReadingAnnotation | null}>({result: isReadingAnnotationResult}));
export const isReadingAnnotationBatchResponse = inferenceResponse(shape<{results: ReadingAnnotationBatchItemOutcome[]}>({results: isReadingAnnotationBatchResults}));
export const isReadingAnnotationWorkerRequest = shape<ReadingAnnotationWorkerRequest>({id: isPositiveSafeInteger, text, language});
export const isReadingAnnotationWorkerBatchRequest = shape<ReadingAnnotationWorkerBatchRequest>({id: isPositiveSafeInteger, items: batchItems});
export const isReadingAnnotationWorkerResponse: Validator<ReadingAnnotationWorkerResponse> = (value): value is ReadingAnnotationWorkerResponse =>
  isMessageRecord(value) && isPositiveSafeInteger(value.id)
  && (value.ok === true ? isReadingAnnotationResult(value.result) : value.ok === false && typeof value.error === 'string');
export const isReadingAnnotationWorkerBatchResponse: Validator<ReadingAnnotationWorkerBatchResponse> = (value): value is ReadingAnnotationWorkerBatchResponse =>
  isMessageRecord(value) && isPositiveSafeInteger(value.id)
  && (value.ok === true ? isReadingAnnotationBatchResults(value.results) : value.ok === false && typeof value.error === 'string');
export function parseReadingAnnotationResponse(value: unknown): ReadingAnnotationResponse {
  return parseMessage(value, isReadingAnnotationResponse, '读音标注响应');
}
export function parseReadingAnnotationBatchResponse(value: unknown): ReadingAnnotationBatchResponse {
  return parseMessage(value, isReadingAnnotationBatchResponse, '批量读音标注响应');
}
