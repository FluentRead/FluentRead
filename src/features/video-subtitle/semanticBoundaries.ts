/**
 * @file src/features/video-subtitle/semanticBoundaries.ts
 * 文件职责：把主动 AI 分析限制为对本地候选句界的选择。
 * 主要内容：协议只接受按源顺序排列且包含末尾的候选 ID；在同一个本地求解器上调整候选权重，不接收模型生成的字幕或时间。
 * 模块边界：不执行网络请求、不改变规则断句路径，也不把必选末界当成完整句的证据。
 */
import {segmentSemanticDocument, type SemanticDocument, type PlayableSemanticUnit} from './semanticSegmentation';

// 当前主线的 Unicode 候选集合已经变化；旧内容脚本不得沿用旧版候选序号请求后台。
export const SEMANTIC_ALGORITHM_VERSION = 3;
export const boundaryId = (offset: number) => `b${offset}`;

export function parseSemanticBoundaryResponse(document: SemanticDocument, value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1
    || !Object.hasOwn(value, 'boundaries')) throw new Error('Invalid boundary response');
  const ids = (value as {boundaries: unknown}).boundaries;
  if (!Array.isArray(ids) || !ids.length || ids.length > document.boundaries.length) throw new Error('Invalid boundary list');
  const allowed = new Map(document.boundaries.map(({offset}) => [boundaryId(offset), offset]));
  let previous = 0;
  for (const id of ids) {
    const offset = allowed.get(id);
    if (offset === undefined || offset <= previous) throw new Error('Invalid boundary order');
    previous = offset;
  }
  if (previous !== document.text.length) throw new Error('Missing final boundary');
  return ids;
}

export function refineSemanticDocument(document: SemanticDocument, response: unknown): PlayableSemanticUnit[] {
  const selected = new Set(parseSemanticBoundaryResponse(document, response));
  const boundaries = document.boundaries.map(({offset}) => ({offset, score: selected.has(boundaryId(offset)) ? 12 : -12}));
  const units = segmentSemanticDocument({...document, boundaries})
    .filter((unit): unit is PlayableSemanticUnit => unit.playback !== null);
  if (document.boundaries.at(-1)!.score <= 0 && units.length) units[units.length - 1].complete = false;
  return units;
}
