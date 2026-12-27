/**
 * @file src/features/translation-center/model/workspace.ts
 * 文件职责：封装翻译中心与视图无关的纯工作台逻辑，包括服务列表顺序合并、拖拽与键盘重排、首次默认选择、按服务字符上限与超时计算、卡片状态判定、服务分组筛选与结果聚合复制。
 * 主要内容：提供无副作用的顺序计算和不可用服务保留逻辑，统一单个卡片状态、动态字符上限、长文本超时档位、延迟文案与快捷键行为决策，使界面组件聚焦于交互与呈现。
 * 模块边界：不读取全局配置、不操作 DOM、不调用浏览器或翻译网络接口；全部输入通过参数显式传入，保持纯函数可测性。
 */
import {MAX_AI_COMPARISON_TEXT_LENGTH, MAX_COMPARISON_TEXT_LENGTH, type ComparisonCard} from './comparison';

export type TranslationCenterCardStatus = 'loading' | 'stale' | 'success' | 'error' | 'cancelled' | 'needsConfig' | 'overLimit' | 'ready';

export interface TranslationCenterServiceOption {
  value: string;
  label: string;
  description?: string;
}

export interface TranslationCenterServiceGroup<T extends TranslationCenterServiceOption = TranslationCenterServiceOption> {
  key: 'ready' | 'configure';
  label: string;
  items: T[];
}

export function sameServiceOrder(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((service, index) => service === right[index]);
}

export function reorderServiceList(order: readonly string[], fromService: string, targetService: string): string[] | null {
  const from = order.indexOf(fromService);
  const target = order.indexOf(targetService);
  if (from < 0 || target < 0 || from === target) return null;
  const next = [...order];
  next.splice(from, 1);
  next.splice(target, 0, fromService);
  return next;
}

export function moveServiceByOffset(order: readonly string[], service: string, offset: number): string[] | null {
  const index = order.indexOf(service);
  const target = index + offset;
  if (index < 0 || target < 0 || target >= order.length) return null;
  return reorderServiceList(order, service, order[target]);
}

export function resolveInitialServices(
  defaultService: string,
  available: ReadonlySet<string>,
  hasCredentialWarning: (service: string) => boolean,
  storedServices: readonly string[],
): string[] {
  const storedOrder = [...new Set(storedServices.filter(service => available.has(service)))];
  if (storedOrder.length) return storedOrder;
  // 空配置是首次使用，只选免密钥服务和用户已配置的网页默认服务。
  return [...new Set([defaultService, 'freeTranslation', 'google'])]
    .filter(service => available.has(service) && !hasCredentialWarning(service))
    .slice(0, 3);
}

export function resolveCardStatus(
  card: ComparisonCard,
  stale: boolean,
  hasCredentialWarning: boolean,
  overLimit = false,
): TranslationCenterCardStatus {
  if (card.status === 'loading') return 'loading';
  if (card.input && stale) return 'stale';
  if (card.status === 'success' || card.status === 'error' || card.status === 'cancelled') return card.status;
  if (hasCredentialWarning) return 'needsConfig';
  return overLimit ? 'overLimit' : 'ready';
}

export function resolveComparisonServiceLimit(
  service: string,
  isAiService: (service: string) => boolean,
): number {
  return isAiService(service) ? MAX_AI_COMPARISON_TEXT_LENGTH : MAX_COMPARISON_TEXT_LENGTH;
}

export function resolveEditorTextLimit(limits: readonly number[]): number {
  let maxLimit = MAX_COMPARISON_TEXT_LENGTH;
  for (let i = 0; i < limits.length; i += 1) {
    if (limits[i] > maxLimit) maxLimit = limits[i];
  }
  return maxLimit;
}

export function resolveNearLimitThreshold(maxLength: number): number {
  return maxLength > MAX_COMPARISON_TEXT_LENGTH ? maxLength - 2_000 : maxLength - 200;
}

export function resolveComparisonRequestTimeoutMs(
  textLength: number,
  isAiLike: boolean,
  configuredAiTimeoutMs: number,
  maxAiTimeoutMs: number,
  graceMs = 1_000,
): number | undefined {
  if (!isAiLike || textLength <= MAX_COMPARISON_TEXT_LENGTH) return undefined;
  const floorMs = textLength > 30_000 ? 480_000 : textLength > 15_000 ? 300_000 : 180_000;
  if (configuredAiTimeoutMs >= floorMs) return undefined;
  return Math.min(maxAiTimeoutMs, floorMs) + graceMs;
}

function matchesServiceKeyword(
  item: TranslationCenterServiceOption,
  keyword: string,
  hasSpace: boolean,
  getSearchableModels: (service: string) => readonly string[],
): boolean {
  if (item.label.toLocaleLowerCase().includes(keyword)) return true;
  if (item.value.toLocaleLowerCase().includes(keyword)) return true;
  if (item.description && item.description.toLocaleLowerCase().includes(keyword)) return true;
  const models = getSearchableModels(item.value);
  for (let i = 0; i < models.length; i += 1) {
    if (models[i].toLocaleLowerCase().includes(keyword)) return true;
  }
  if (!hasSpace) return false;
  return [item.label, item.value, item.description || '', ...models].join(' ').toLocaleLowerCase().includes(keyword);
}

export function filterAndGroupServices<T extends TranslationCenterServiceOption>(
  items: readonly T[],
  query: string,
  getSearchableModels: (service: string) => readonly string[],
  hasCredentialWarning: (service: string) => boolean,
  labels: {ready: string; configure: string},
): TranslationCenterServiceGroup<T>[] {
  const keyword = query.toLocaleLowerCase();
  const hasKeyword = keyword.length > 0;
  const hasSpace = hasKeyword && keyword.includes(' ');
  const readyItems: T[] = [];
  const configureItems: T[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (hasKeyword && !matchesServiceKeyword(item, keyword, hasSpace, getSearchableModels)) continue;
    if (hasCredentialWarning(item.value)) configureItems.push(item);
    else readyItems.push(item);
  }
  const groups: TranslationCenterServiceGroup<T>[] = [];
  if (readyItems.length > 0) groups.push({key: 'ready', label: labels.ready, items: readyItems});
  if (configureItems.length > 0) groups.push({key: 'configure', label: labels.configure, items: configureItems});
  return groups;
}

export function formatCopyAllPayload(
  cards: readonly ComparisonCard[],
  getServiceLabel: (service: string) => string,
): string {
  return cards.map(card => `${getServiceLabel(card.service)}\n${card.result}`).join('\n\n');
}

export function formatLatency(durationMs: number): string {
  if (durationMs >= 1000) return `${(durationMs / 1000).toFixed(1)}s`;
  return `${Math.max(1, Math.round(durationMs))}ms`;
}
