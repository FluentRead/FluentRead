/**
 * @file src/features/settings/model/serviceQuickStart.ts
 * 文件职责：为翻译服务目录顶部的“三路径快速上手引导”提供纯分类判定、分组筛选与计数逻辑。
 * 主要内容：划分“开箱即用免费服务 / 配置 AI 模型密钥 / 完全离线本地运行”三条新手引导路径，支持识别本机 Ollama、浏览器内置与本地模型以及指向 localhost/127.0.0.1 的自定义服务（如 LM Studio）。
 * 模块边界：零 DOM 与 Vue 依赖的纯模型模块，不修改配置或默认翻译服务，仅消费目录服务标识与可选端点映射。
 */
import {services, servicesType} from '@/src/core/config/catalog';
import {isCustomOpenAIProviderId} from '@/src/core/config/customOpenAI';
import type {ServiceGroup, ServiceOption} from '@/src/ui/view-model/serviceCatalog';

export type ServiceQuickStartPathId = 'free' | 'ai' | 'local';

export interface ServiceQuickStartPathDefinition {
  readonly id: ServiceQuickStartPathId;
  readonly icon: 'zap' | 'sparkles' | 'shield';
  readonly titleKey: string;
  readonly descriptionKey: string;
  readonly badgeKey: string;
}

export const SERVICE_QUICK_START_PATHS: readonly ServiceQuickStartPathDefinition[] = [
  {
    id: 'free',
    icon: 'zap',
    titleKey: 'settingsUx.quickStart.free.title',
    descriptionKey: 'settingsUx.quickStart.free.desc',
    badgeKey: 'settingsUx.quickStart.free.badge',
  },
  {
    id: 'ai',
    icon: 'sparkles',
    titleKey: 'settingsUx.quickStart.ai.title',
    descriptionKey: 'settingsUx.quickStart.ai.desc',
    badgeKey: 'settingsUx.quickStart.ai.badge',
  },
  {
    id: 'local',
    icon: 'shield',
    titleKey: 'settingsUx.quickStart.local.title',
    descriptionKey: 'settingsUx.quickStart.local.desc',
    badgeKey: 'settingsUx.quickStart.local.badge',
  },
];

const ZERO_SETUP_FREE_SERVICES: ReadonlySet<string> = new Set([
  services.freeTranslation,
  services.microsoft,
  services.google,
  services.bilibili,
  services.myMemory,
]);

const BUILTIN_LOCAL_SERVICES: ReadonlySet<string> = new Set([
  services.ollama,
  services.localTranslation,
  services.chromeTranslator,
]);

const LOCAL_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  '[::1]',
]);

/** 判断自定义接口地址是否指向本机（如 LM Studio / llama.cpp / 本地 Ollama）。 */
export function isLocalServiceEndpoint(endpoint: string | undefined): boolean {
  if (!endpoint) return false;
  try {
    const parsed = new URL(endpoint.trim());
    return LOCAL_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** 判断指定服务是否归属于某一条快速上手路径。 */
export function matchesServiceQuickStartPath(
  serviceId: string,
  pathId: ServiceQuickStartPathId,
  customEndpoint?: string,
): boolean {
  if (pathId === 'free') {
    return ZERO_SETUP_FREE_SERVICES.has(serviceId);
  }
  if (pathId === 'local') {
    if (BUILTIN_LOCAL_SERVICES.has(serviceId)) return true;
    return isCustomOpenAIProviderId(serviceId) && isLocalServiceEndpoint(customEndpoint);
  }
  // ai 路径：所有需要/支持云端 AI 模型密钥的提供商（排除纯本机 Ollama 与开发态 ChatGPT 套餐）。
  if (serviceId === services.ollama || serviceId === services.chatgptPlan) return false;
  if (isCustomOpenAIProviderId(serviceId) && isLocalServiceEndpoint(customEndpoint)) return false;
  return servicesType.isAI(serviceId);
}

/** 统计目录中匹配指定路径的服务数量。 */
export function countServicesForQuickStartPath(
  items: readonly ServiceOption[],
  pathId: ServiceQuickStartPathId,
  customEndpoints?: Readonly<Record<string, string>>,
): number {
  let count = 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (matchesServiceQuickStartPath(item.value, pathId, customEndpoints?.[item.value])) {
      count += 1;
    }
  }
  return count;
}

/** 按当前激活的快速上手路径过滤服务目录分组；未选中路径时原样返回。 */
export function filterGroupsByQuickStartPath(
  groups: readonly ServiceGroup[],
  pathId: ServiceQuickStartPathId | null,
  customEndpoints?: Readonly<Record<string, string>>,
): ServiceGroup[] {
  if (!pathId) return [...groups];
  const filtered: ServiceGroup[] = [];
  for (let i = 0; i < groups.length; i += 1) {
    const group = groups[i]!;
    const items = group.items.filter(item =>
      matchesServiceQuickStartPath(item.value, pathId, customEndpoints?.[item.value]),
    );
    if (items.length > 0) filtered.push({...group, items});
  }
  return filtered;
}
