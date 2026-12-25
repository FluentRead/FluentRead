/**
 * @file src/app/document-translation/model/documentModelOverrides.ts
 * 文件职责：提供文档翻译模型映射与 featureModels.document 覆盖的浅比较及增量合并纯函数。
 * 主要内容：导出 DocumentModelMapping 类型、sameDocumentModelMapping、mergeChangedDocumentModelMapping、sameDocumentFeatureModels 与 mergeChangedDocumentFeatureModels。
 * 模块边界：零副作用纯函数模块，不读写 Vue 响应式对象或持久化存储，仅供文档工作台设置合并复用。
 */
import type {Config} from '@/src/app/document-translation';

export type DocumentModelMapping = Config['documentModel'];

export function sameDocumentModelMapping(left: DocumentModelMapping, right: DocumentModelMapping): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every((key) => left[key] === right[key]);
}

export function mergeChangedDocumentModelMapping(
  latest: DocumentModelMapping,
  previous: DocumentModelMapping,
  next: DocumentModelMapping,
): DocumentModelMapping {
  const merged = {...latest};
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  keys.forEach((key) => {
    if (previous[key] === next[key]) return;
    if (Object.prototype.hasOwnProperty.call(next, key)) merged[key] = next[key];
    else delete merged[key];
  });
  return merged;
}

export function sameDocumentFeatureModels(left?: Config['featureModels'], right?: Config['featureModels']): boolean {
  return sameDocumentModelMapping(left?.document || {}, right?.document || {});
}

export function mergeChangedDocumentFeatureModels(
  latest: Config['featureModels'] | undefined,
  previous: Config['featureModels'] | undefined,
  next: Config['featureModels'] | undefined,
): Config['featureModels'] {
  const merged = {...(latest || {})};
  const nextDocument = mergeChangedDocumentModelMapping(
    latest?.document || {},
    previous?.document || {},
    next?.document || {},
  );
  if (Object.keys(nextDocument).length > 0) merged.document = nextDocument;
  else delete merged.document;
  return merged;
}

export type DocumentConfigPatch = Partial<Pick<Config,
  'from' | 'to' | 'documentService' | 'documentModel' | 'documentCustomModel' | 'documentGlossaryIds' | 'documentTranslateImages' | 'featureModels'
>>;

export function buildDocumentConfigPatch(
  value: Config,
  previous: Config,
  authority: Config,
): DocumentConfigPatch {
  const patch: DocumentConfigPatch = {};
  if (value.from !== previous.from) patch.from = value.from;
  if (value.to !== previous.to) patch.to = value.to;
  if (value.documentService !== previous.documentService) patch.documentService = value.documentService;
  if (value.documentTranslateImages !== previous.documentTranslateImages) {
    patch.documentTranslateImages = value.documentTranslateImages;
  }
  if (JSON.stringify(value.documentGlossaryIds) !== JSON.stringify(previous.documentGlossaryIds)) {
    patch.documentGlossaryIds = value.documentGlossaryIds === null ? null : [...value.documentGlossaryIds];
  }
  if (!sameDocumentModelMapping(value.documentModel, previous.documentModel)) {
    patch.documentModel = mergeChangedDocumentModelMapping(
      authority.documentModel,
      previous.documentModel,
      value.documentModel,
    );
  }
  if (!sameDocumentModelMapping(value.documentCustomModel, previous.documentCustomModel)) {
    patch.documentCustomModel = mergeChangedDocumentModelMapping(
      authority.documentCustomModel,
      previous.documentCustomModel,
      value.documentCustomModel,
    );
  }
  if (!sameDocumentFeatureModels(value.featureModels, previous.featureModels)) {
    patch.featureModels = mergeChangedDocumentFeatureModels(
      authority.featureModels,
      previous.featureModels,
      value.featureModels,
    );
  }
  return patch;
}
